/* Extracted verbatim from test-configuration.html inline <script> (v2, 2026-12-23).
   Loaded as a classic script at the same position, so execution order
   and global scope are unchanged. */

        /* =========================================================
           DATA STORE
        ========================================================= */

        let categories = [
            { "id": "cat-1", "name": "Hematology", "description": "Blood cell counts, morphology and hematologic disorders", "icon": "🩸", "status": "active" },
            { "id": "cat-2", "name": "Clinical Chemistry", "description": "Routine blood chemistry and metabolic investigations", "icon": "🧬", "status": "active" },
            { "id": "cat-3", "name": "Microbiology", "description": "Culture, microscopy and antimicrobial investigations", "icon": "🦠", "status": "active" },
            { "id": "cat-4", "name": "Immunology & Serology", "description": "Antibodies, antigens and immune-related investigations", "icon": "🧪", "status": "active" },
            { "id": "cat-5", "name": "Endocrinology", "description": "Hormones and endocrine function testing", "icon": "⚗️", "status": "active" },
            { "id": "cat-6", "name": "Coagulation", "description": "Hemostasis and coagulation studies", "icon": "🩸", "status": "active" },
            { "id": "cat-7", "name": "Urinalysis", "description": "Physical, chemical and microscopic urine examination", "icon": "💧", "status": "active" },
            { "id": "cat-8", "name": "Parasitology", "description": "Parasitic infection investigations", "icon": "🔬", "status": "active" },
            { "id": "cat-9", "name": "Blood Bank", "description": "ABO/Rh, compatibility and transfusion testing", "icon": "🩸", "status": "active" },
            { "id": "cat-10", "name": "Molecular Diagnostics", "description": "Nucleic-acid based laboratory investigations", "icon": "🧬", "status": "active" }
        ];

        let panels = [
            {
                "id": "pan-1",
                "name": "Full Blood Count (FBC)",
                "code": "FBC",
                "categoryId": "cat-1",
                "description": "Complete blood count with red cell indices, white cell differential and platelets",
                "specimenType": "Whole Blood",
                "container": "EDTA Tube",
                "resultType": "quantitative",
                "status": "active",
                "tests": [
                    { "name": "Hemoglobin", "code": "HB", "unit": "g/dL", "required": 1 },
                    { "name": "RBC", "code": "RBC", "unit": "x10^12/L", "required": 1 },
                    { "name": "Hematocrit / PCV", "code": "HCT", "unit": "%", "required": 1 },
                    { "name": "MCV", "code": "MCV", "unit": "fL", "required": 1 },
                    { "name": "MCH", "code": "MCH", "unit": "pg", "required": 1 },
                    { "name": "MCHC", "code": "MCHC", "unit": "g/dL", "required": 1 },
                    { "name": "RDW-CV", "code": "RDWCV", "unit": "%", "required": 1 },
                    { "name": "WBC", "code": "WBC", "unit": "x10^9/L", "required": 1 },
                    { "name": "Neutrophils", "code": "NEUT", "unit": "%", "required": 1 },
                    { "name": "Lymphocytes", "code": "LYMPH", "unit": "%", "required": 1 },
                    { "name": "Monocytes", "code": "MONO", "unit": "%", "required": 1 },
                    { "name": "Eosinophils", "code": "EOS", "unit": "%", "required": 1 },
                    { "name": "Basophils", "code": "BASO", "unit": "%", "required": 1 },
                    { "name": "Platelets", "code": "PLT", "unit": "x10^9/L", "required": 1 },
                    { "name": "MPV", "code": "MPV", "unit": "fL", "required": 0 }
                ]
            },
            {
                "id": "pan-40",
                "name": "Malaria Panel",
                "code": "MALARIA",
                "categoryId": "cat-8",
                "description": "Malaria parasite detection and reporting",
                "specimenType": "Whole Blood",
                "container": "EDTA Tube",
                "resultType": "qualitative",
                "status": "active",
                "tests": [
                    { "name": "Malaria RDT", "code": "MRDT", "unit": "", "resultType": "qualitative", "possibleValues": ["Negative", "Positive", "Invalid"], "normalValues": ["Negative"], "required": 1 },
                    { "name": "Malaria Species", "code": "MSPEC", "unit": "", "resultType": "categorical", "possibleValues": ["P. falciparum", "P. vivax", "P. malariae", "P. ovale", "Mixed infection", "Not identified"], "normalValues": ["Not identified"], "required": 0 },
                    { "name": "Parasite Density", "code": "PDENS", "unit": "parasites/µL", "required": 0 }
                ]
            }
        ];

        let referenceRanges = {
            "pan-1": {
                "0-12 months": {
                    "all": {
                        "Hemoglobin": { "type": "quantitative", "min": 11.0, "max": 16.5, "criticalLow": 7.0, "criticalHigh": 20.0 },
                        "WBC": { "type": "quantitative", "min": 6.0, "max": 18.0, "criticalLow": 2.0, "criticalHigh": 30.0 },
                        "Platelets": { "type": "quantitative", "min": 150, "max": 450, "criticalLow": 50, "criticalHigh": 700 }
                    }
                }
            },
            "pan-40": {
                "all": {
                    "all": {
                        "Malaria RDT": { "type": "qualitative", "possibleValues": ["Negative", "Positive", "Invalid"], "normalValues": ["Negative"], "abnormalFlag": "H*" },
                        "Malaria Species": { "type": "categorical", "possibleValues": ["P. falciparum", "P. vivax", "P. malariae", "P. ovale", "Mixed infection", "Not identified"], "normalValues": ["Not identified"], "abnormalFlag": "H*" },
                        "Parasite Density": { "type": "quantitative", "min": 0, "max": 100000, "criticalLow": 0, "criticalHigh": 200000 }
                    }
                }
            }
        };

        let editedRanges = {};
        let editingPanelId = null;
        let editingAgeGroup = null;
        let editingSex = null;
        let panelTests = [];
        let tests = [];
        let editingPanelTestIndex = null;

        /* =========================================================
           UNIT DATABASE
        ========================================================= */

        const DEFAULT_UNITS = [
            { id: 'unit-gdl', symbol: 'g/dL', name: 'grams per decilitre', category: 'Concentration' },
            { id: 'unit-gl', symbol: 'g/L', name: 'grams per litre', category: 'Concentration' },
            { id: 'unit-mgdl', symbol: 'mg/dL', name: 'milligrams per decilitre', category: 'Concentration' },
            { id: 'unit-mgl', symbol: 'mg/L', name: 'milligrams per litre', category: 'Concentration' },
            { id: 'unit-ugdl', symbol: 'µg/dL', name: 'micrograms per decilitre', category: 'Concentration' },
            { id: 'unit-umoll', symbol: 'µmol/L', name: 'micromoles per litre', category: 'Concentration' },
            { id: 'unit-mmoll', symbol: 'mmol/L', name: 'millimoles per litre', category: 'Concentration' },
            { id: 'unit-moll', symbol: 'mol/L', name: 'moles per litre', category: 'Concentration' },
            { id: 'unit-ngml', symbol: 'ng/mL', name: 'nanograms per millilitre', category: 'Concentration' },
            { id: 'unit-pgml', symbol: 'pg/mL', name: 'picograms per millilitre', category: 'Concentration' },
            { id: 'unit-iu-l', symbol: 'IU/L', name: 'international units per litre', category: 'Enzyme Activity' },
            { id: 'unit-u-l', symbol: 'U/L', name: 'units per litre', category: 'Enzyme Activity' },
            { id: 'unit-ku-l', symbol: 'kU/L', name: 'kilo-units per litre', category: 'Enzyme Activity' },
            { id: 'unit-cells-ul', symbol: 'cells/µL', name: 'cells per microlitre', category: 'Cell Count' },
            { id: 'unit-x10-9-l', symbol: '×10^9/L', name: 'times ten to the ninth per litre', category: 'Cell Count' },
            { id: 'unit-x10-12-l', symbol: '×10^12/L', name: 'times ten to the twelfth per litre', category: 'Cell Count' },
            { id: 'unit-fl', symbol: 'fL', name: 'femtolitres', category: 'Volume' },
            { id: 'unit-pl', symbol: 'pL', name: 'picolitres', category: 'Volume' },
            { id: 'unit-ml', symbol: 'mL', name: 'millilitres', category: 'Volume' },
            { id: 'unit-ul', symbol: 'µL', name: 'microlitres', category: 'Volume' },
            { id: 'unit-percent', symbol: '%', name: 'percent', category: 'Percentage' },
            { id: 'unit-pg', symbol: 'pg', name: 'picograms', category: 'Mass' },
            { id: 'unit-sec', symbol: 's', name: 'seconds', category: 'Time' },
            { id: 'unit-min', symbol: 'min', name: 'minutes', category: 'Time' },
            { id: 'unit-inr', symbol: 'INR', name: 'international normalized ratio', category: 'Other' },
            { id: 'unit-ph', symbol: 'pH', name: 'pH units', category: 'Other' },
            { id: 'unit-cfu', symbol: 'CFU/mL', name: 'colony-forming units per millilitre', category: 'Other' },
            { id: 'unit-copies', symbol: 'copies/mL', name: 'copies per millilitre', category: 'Other' },
            { id: 'unit-od', symbol: 'OD', name: 'optical density', category: 'Other' },
            { id: 'unit-uhpf', symbol: '/HPF', name: 'per high power field', category: 'Cell Count' },
            { id: 'unit-iuml', symbol: 'IU/mL', name: 'international units per millilitre', category: 'Enzyme Activity' },
            { id: 'unit-miu-l', symbol: 'mIU/L', name: 'milli-international units per litre', category: 'Enzyme Activity' },
            { id: 'unit-miu-ml', symbol: 'mIU/mL', name: 'milli-international units per millilitre', category: 'Concentration' },
            { id: 'unit-mgl-feu', symbol: 'mg/L FEU', name: 'milligrams per litre FEU', category: 'Concentration' },
            { id: 'unit-ngl', symbol: 'ng/L', name: 'nanograms per litre', category: 'Concentration' },
            { id: 'unit-ngdl', symbol: 'ng/dL', name: 'nanograms per decilitre', category: 'Concentration' },
            { id: 'unit-ngmlh', symbol: 'ng/mL/h', name: 'nanograms per millilitre per hour', category: 'Concentration' },
            { id: 'unit-parasites-ul', symbol: 'parasites/µL', name: 'parasites per microlitre', category: 'Cell Count' },
            { id: 'unit-pmol-l', symbol: 'pmol/L', name: 'picomoles per litre', category: 'Concentration' },
            { id: 'unit-mlmin173', symbol: 'mL/min/1.73m²', name: 'millilitres per minute per 1.73 square metres', category: 'Other' },
            { id: 'unit-ratio', symbol: 'ratio', name: 'ratio', category: 'Other' }
        ];

        let units = (() => {
            try {
                const saved = JSON.parse(localStorage.getItem('labcore_units'));
                if (!Array.isArray(saved)) return DEFAULT_UNITS.map(u => ({ ...u }));
                const merged = [...saved];
                DEFAULT_UNITS.forEach(defaultUnit => {
                    if (!merged.some(u => u.symbol.toLowerCase() === defaultUnit.symbol.toLowerCase())) {
                        merged.push({ ...defaultUnit });
                    }
                });
                return merged;
            } catch (e) {
                return DEFAULT_UNITS.map(u => ({ ...u }));
            }
        })();

        /* =========================================================
           LOAD/SAVE
        ========================================================= */

        function loadSharedPanelDatabase() {
            try {
                const savedPanels = JSON.parse(localStorage.getItem('labcore_panels') || 'null');
                if (Array.isArray(savedPanels) && savedPanels.length) {
                    const merged = [...panels];
                    savedPanels.forEach(saved => {
                        const i = merged.findIndex(p => p.id === saved.id || String(p.code).toUpperCase() === String(saved.code).toUpperCase());
                        if (i >= 0) merged[i] = { ...merged[i], ...saved };
                        else merged.push(saved);
                    });
                    panels = merged;
                }
                const savedTests = JSON.parse(localStorage.getItem('labcore_tests') || '[]');
                if (Array.isArray(savedTests)) tests = savedTests;
                const savedRanges = JSON.parse(localStorage.getItem('labcore_reference_ranges') || 'null');
                if (savedRanges && typeof savedRanges === 'object') {
                    Object.keys(savedRanges).forEach(pid => { referenceRanges[pid] = savedRanges[pid]; });
                }
            } catch (e) { tests = []; }
        }

        function saveSharedPanelDatabase() {
            try { localStorage.setItem('labcore_panels', JSON.stringify(panels)); } catch (e) {}
            try { localStorage.setItem('labcore_reference_ranges', JSON.stringify(referenceRanges)); } catch (e) {}
            try { localStorage.setItem('lc_panels', JSON.stringify(panels)); } catch (e) {}
        }

        function saveUnits() {
            try { localStorage.setItem('labcore_units', JSON.stringify(units)); } catch (e) {}
        }

        const today = new Date();
        document.getElementById("currentDate").textContent =
            today.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });

        /* =========================================================
           VALIDATION
        ========================================================= */

        function validateField(input, errorId) {
            const value = input.value.trim();
            const errorEl = document.getElementById(errorId);
            if (!errorEl) return;
            if (!value) {
                input.classList.remove('lc-input-success', 'lc-input-error', 'lc-input-warning');
                errorEl.textContent = '';
                errorEl.className = 'lc-validation-message';
                return;
            }
            if (value.length >= 2) {
                input.classList.add('lc-input-success');
                input.classList.remove('lc-input-error', 'lc-input-warning');
                errorEl.textContent = '✓ Valid';
                errorEl.className = 'lc-validation-message success';
            } else {
                input.classList.add('lc-input-warning');
                input.classList.remove('lc-input-success', 'lc-input-error');
                errorEl.textContent = '⚠ Please enter at least 2 characters';
                errorEl.className = 'lc-validation-message warning';
            }
        }

        function showToast(message, type = "success") {
            if (window.lcMessage) return window.lcMessage(message, type);
            const container = document.getElementById("toastContainer");
            const toast = document.createElement("div");
            toast.className = `toast toast-${type}`;
            toast.textContent = message;
            container.appendChild(toast);
            setTimeout(() => {
                toast.style.opacity = "0";
                toast.style.transform = "translateX(100%)";
                toast.style.transition = "all 0.3s ease-out";
                setTimeout(() => toast.remove(), 300);
            }, 4000);
        }

        /* =========================================================
           TABS
        ========================================================= */

        document.querySelectorAll('.tab').forEach(tab => {
            tab.addEventListener('click', function () {
                document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
                document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
                this.classList.add('active');
                document.getElementById('tab-' + this.dataset.tab).classList.add('active');

                if (this.dataset.tab === 'panels') renderPanels();
                if (this.dataset.tab === 'ranges') populateRangeSelect();
                if (this.dataset.tab === 'units') renderUnitList();
                if (this.dataset.tab === 'pricing' && typeof renderPricing === 'function') renderPricing();
            });
        });

        /* =========================================================
           CATEGORIES
        ========================================================= */

        function renderCategories() {
            const grid = document.getElementById('categoryGrid');
            grid.innerHTML = '';
            categories.forEach(cat => {
                const card = document.createElement('div');
                card.className = 'category-card';
                const panelCount = panels.filter(p => p.categoryId === cat.id).length;
                card.innerHTML = `
                    <div class="category-icon">${escapeHtml(cat.icon || '📋')}</div>
                    <div class="category-name">${escapeHtml(cat.name)}</div>
                    <div class="category-desc">${escapeHtml(cat.description || '')}</div>
                    <div class="category-meta">
                        <span>${panelCount} panels</span>
                        <span class="category-badge ${cat.status === 'active' ? 'badge-active' : 'badge-inactive'}">${escapeHtml(cat.status)}</span>
                    </div>
                    <div style="margin-top:10px;display:flex;gap:6px;">
                        <button class="btn btn-sm" onclick="editCategory('${cat.id}')">✏️ Edit</button>
                        <button class="btn btn-sm btn-danger" onclick="deleteCategory('${cat.id}')">🗑️</button>
                    </div>
                `;
                grid.appendChild(card);
            });
        }

        function showCreateCategory() {
  document.getElementById('categoryModalTitle').textContent = 'Create Category';
  delete document.getElementById('categoryModal').dataset.editingId;
  document.getElementById('categoryName').value = '';
  document.getElementById('categoryDesc').value = '';
  document.getElementById('categoryIcon').value = '📋';
  document.getElementById('categoryStatus').value = 'active';
  document.getElementById('categoryName-error').textContent = '';
  document.getElementById('categoryName-error').className = 'lc-validation-message';
  document.getElementById('categoryModal').classList.add('active');
  setTimeout(() => document.getElementById('categoryName').focus(), 100);
}

        function editCategory(id) {
  const cat = categories.find(c => c.id === id);
  if (!cat) return;
  document.getElementById('categoryModalTitle').textContent = 'Edit Category';
  document.getElementById('categoryModal').dataset.editingId = id;
  document.getElementById('categoryName').value = cat.name;
  document.getElementById('categoryDesc').value = cat.description || '';
  document.getElementById('categoryIcon').value = cat.icon || '📋';
  document.getElementById('categoryStatus').value = cat.status;
  document.getElementById('categoryName-error').textContent = '';
  document.getElementById('categoryName-error').className = 'lc-validation-message';
  document.getElementById('categoryModal').classList.add('active');
  setTimeout(() => document.getElementById('categoryName').focus(), 100);
}

function saveCategory() {
  const name = document.getElementById('categoryName').value.trim();
  if (!name) {
    showToast('Category name is required', 'error');
    document.getElementById('categoryName').focus();
    return;
  }
  const data = {
    name,
    description: document.getElementById('categoryDesc').value.trim(),
    icon: document.getElementById('categoryIcon').value.trim() || '📋',
    status: document.getElementById('categoryStatus').value
  };

  const editingId = document.getElementById('categoryModal').dataset.editingId;
  if (editingId) {
    const cat = categories.find(c => c.id === editingId);
    if (cat) {
      Object.assign(cat, data);
      showToast('Category updated successfully');
    } else {
      showToast('Category not found', 'error');
      return;
    }
    delete document.getElementById('categoryModal').dataset.editingId;
  } else {
    data.id = 'cat-' + Date.now();
    categories.push(data);
    showToast('Category created successfully');
  }

  closeModal('categoryModal');
  if (window.lcApiSavePanelCategories) {
    window.lcApiSavePanelCategories(categories).then(function(r){
      if (r && Array.isArray(r.categories)) { categories = r.categories; renderCategories(); populateCategorySelects(); }
    }).catch(function(e){ showToast('Department saved on screen but server save failed: ' + e.message, 'error'); });
  }
  renderCategories();
  populateCategorySelects();
}

        function deleteCategory(id) {
            if (!confirm('Delete this category? This will not delete associated panels.')) return;
            categories = categories.filter(c => c.id !== id);
            renderCategories();
            populateCategorySelects();
            if (window.lcApiSavePanelCategories) window.lcApiSavePanelCategories(categories).catch(function(e){ showToast('Server delete failed: ' + e.message, 'error'); });
            showToast('Category deleted');
        }

        /* =========================================================
           PANELS
        ========================================================= */

        function populateCategorySelects() {
            const panelSel = document.getElementById('panelCategory');
            if (panelSel) {
                const cur = panelSel.value;
                panelSel.innerHTML = categories.filter(c => c.status === 'active').map(c =>
                    `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
                if (cur && [...panelSel.options].some(o => o.value === cur)) panelSel.value = cur;
            }
            const filterSel = document.getElementById('panelCategoryFilter');
            if (filterSel) {
                const cur = filterSel.value || 'all';
                const known = new Set(categories.map(c => c.id));
                const hasUnknown = panels.some(pn => pn.categoryId && !known.has(pn.categoryId));
                filterSel.innerHTML = '<option value="all">All Departments</option>' +
                    categories.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('') +
                    (hasUnknown ? '<option value="__unknown">Other / Uncategorized</option>' : '');
                filterSel.value = [...filterSel.options].some(o => o.value === cur) ? cur : 'all';
            }
            renderPanels();
        }

        /* No price field in panel creation. Panels are created
           unpriced (Needs pricing badge); admin/receptionist set every
           price and, since v8.9.44, Lab Scientist/Lab Manager may
           add/update Laboratory prices in Price Management / here. */
        var panelPricesLoaded = false;
        function canEditPricesHere() {
            return window.lcCanEditPrices ? window.lcCanEditPrices() : false;
        }
        function canEditLabPricesHere() {
            return window.lcCanEditLabPrices ? window.lcCanEditLabPrices() : false;
        }
        function canEditPriceCategoryHere(category) {
            return canEditPricesHere() ||
                (category === 'labTests' && canEditLabPricesHere());
        }
        var PRICE_LOCK_MSG = 'View only — admin/receptionist edit every price; Lab Scientist/Lab Manager add/update Laboratory prices';
        function panelPriceValue(p) {
            var catalogue = window.lcGetLabTestPrice ? (Number(window.lcGetLabTestPrice(p.name, 0)) || 0) : 0;
            return Math.max(catalogue, Number(p.price) || 0);
        }
        /* v8.9.49: priced = tag OFF immediately, everywhere. */
        window.addEventListener('labcore:prices-changed', function () {
            panelPricesLoaded = true; renderPanels();
        });
        window.addEventListener('labcore:prices-loaded', function () {
            panelPricesLoaded = true; renderPanels();
        });
        function panelNeedsPricing(p) {
            return panelPricesLoaded && !(panelPriceValue(p) > 0);
        }
        if (window.lcEnsurePricesLoaded) {
            window.lcEnsurePricesLoaded().then(function () {
                panelPricesLoaded = true;
                renderPanels();
                var pricingTab = document.getElementById('tab-pricing');
                if (pricingTab && pricingTab.classList.contains('active')) renderPricing();
            }).catch(function () {});
        }

        function renderPanels() {
            const filter = document.getElementById('panelCategoryFilter').value;
            const statusFilter = document.getElementById('panelStatusFilter') ? document.getElementById('panelStatusFilter').value : 'all';
            const q = (document.getElementById('panelSearchInput') && document.getElementById('panelSearchInput').value || '').trim().toLowerCase();
            const list = document.getElementById('panelList');
            const suggestionList = document.getElementById('panelSearchSuggestions');
            if (suggestionList) {
                const suggestions = new Set();
                panels.forEach(p => {
                    if (p.name) suggestions.add(p.name);
                    if (p.code) suggestions.add(p.code);
                    (p.tests || []).forEach(t => {
                        if (t.name) suggestions.add(t.name);
                        if (t.code) suggestions.add(t.code);
                    });
                });
                suggestionList.innerHTML = Array.from(suggestions).sort().slice(0, 500)
                    .map(value => `<option value="${escapeHtml(value)}"></option>`).join('');
            }

            let filtered = filter === 'all' ? panels : filter === '__unknown' ? panels.filter(p => !categories.some(c => c.id === p.categoryId)) : panels.filter(p => p.categoryId === filter);
            if (statusFilter === 'active') filtered = filtered.filter(p => !p.status || p.status === 'active');

            let matchedTestsByPanel = {};
            if (q) {
                if (typeof Fuse !== 'undefined') {
                    try {
                        const fuse = new Fuse(filtered, { keys: ['name', 'code', 'tests.name', 'tests.code'], threshold: 0.4 });
                        filtered = fuse.search(q).map(r => r.item);
                    } catch (e) {
                        filtered = filtered.filter(p => {
                            const inPanel = (p.name || '').toLowerCase().includes(q) || (p.code || '').toLowerCase().includes(q) || (p.department || p.categoryName || '').toLowerCase().includes(q);
                            const matchedTests = (p.tests || []).filter(t => (t.name || '').toLowerCase().includes(q) || (t.code || '').toLowerCase().includes(q));
                            if (matchedTests.length) matchedTestsByPanel[p.id] = matchedTests;
                            return inPanel || matchedTests.length > 0;
                        });
                    }
                } else {
                    filtered = filtered.filter(p => {
                        const inPanel = (p.name || '').toLowerCase().includes(q) || (p.code || '').toLowerCase().includes(q) || (p.department || p.categoryName || '').toLowerCase().includes(q);
                        const matchedTests = (p.tests || []).filter(t => (t.name || '').toLowerCase().includes(q) || (t.code || '').toLowerCase().includes(q));
                        if (matchedTests.length) matchedTestsByPanel[p.id] = matchedTests;
                        return inPanel || matchedTests.length > 0;
                    });
                }
            }

            document.getElementById('panelCount').textContent = `${filtered.length} panel(s)${q ? ' matching "' + q + '"' : ''}`;

            if (filtered.length === 0) {
                list.innerHTML = `<div class="empty-state"><h3>No panels found</h3><p>Try a different search term, or create a new panel</p></div>`;
                return;
            }

            const byDept = {};
            filtered.forEach(p => {
                const cat = categories.find(c => c.id === p.categoryId);
                const deptName = cat ? cat.name : 'Uncategorized';
                (byDept[deptName] = byDept[deptName] || []).push(p);
            });

            list.innerHTML = Object.keys(byDept).sort().map(deptName => {
                const deptPanels = byDept[deptName].map(p => {
                    const resultTypeBadge = p.resultType === 'quantitative' ? 'badge-quantitative' :
                        p.resultType === 'qualitative' ? 'badge-qualitative' : 'badge-categorical';
                    const matches = matchedTestsByPanel[p.id];
                    const testChips = (p.tests || []).map(t => {
                        const hit = matches && matches.some(m => m.name === t.name);
                        let modeTag = '';
                        if (t.resultMode === 'dual' || t.resultType === 'dual') modeTag = ' <span style="font-size:9px;color:#1E7A46;">(dual)</span>';
                        else if ((t.resultMode === 'coded' || t.resultType === 'qualitative' || t.resultType === 'categorical') && t.possibleValues && t.possibleValues.length) {
                            modeTag = ' <span style="font-size:9px;color:#6b21a8;">(' + t.possibleValues.length + ' opts)</span>';
                        }
                        return `<span class="tag" style="${hit ? 'background:#fff3df;border-color:#e0b566;font-weight:700;' : ''}">${escapeHtml(t.name)}${modeTag}</span>`;
                    }).join(' ');
                    return `
                        <div class="panel-item">
                            <div class="panel-info">
                                <div>
                                    <span class="panel-name">${escapeHtml(p.name)}</span>
                                    <span class="panel-code">${escapeHtml(p.code)}</span>
                                    <span class="panel-status ${(!p.status || p.status === 'active') ? 'badge-active' : 'badge-inactive'}">${escapeHtml(p.status || 'active')}</span><span class="dept-badge">${escapeHtml(p.department || p.categoryName || deptName)}</span>
                                    <span class="result-type-badge ${resultTypeBadge}">${escapeHtml(p.resultType)}</span>${panelNeedsPricing(p) ? '<span style="display:inline-block;background:#ff9800;color:#fff;font-weight:700;font-size:10px;border-radius:10px;padding:1px 8px;margin-left:4px;" title="Price is set in Price Management by admin / receptionist">Needs pricing</span>' : ''}
                                </div>
                                <div class="panel-desc">${escapeHtml(p.description || '')}</div>
                                 <div class="panel-details">
                                    <span>🧪 ${escapeHtml(p.specimenType)}</span>
                                    <span>📦 ${escapeHtml(p.container)}</span>
                                    <span>🔬 ${(p.tests || []).length} parameter(s)</span>
                                    ${p.loincCode ? `<span>LOINC: ${escapeHtml(p.loincCode)}</span>` : ''}
                                    ${p.snomedCode ? `<span>SNOMED: ${escapeHtml(p.snomedCode)}</span>` : ''}
                                    ${p.tatHours ? `<span>⏱ ${p.tatValue != null ? p.tatValue + ' ' + (p.tatUnit === 'minutes' ? 'min' : 'h') : p.tatHours + 'h'} TAT</span>` : ''}
                                </div>
                                ${testChips ? `<div class="tags" style="margin-top:6px;display:flex;flex-wrap:wrap;gap:4px">${testChips}</div>` : ''}
                            </div>
                            <div class="panel-actions">
                                <button class="edit-btn" onclick="editPanel('${p.id}')">✏️ Edit panel</button>
                                <button class="delete-btn" onclick="deletePanel('${p.id}')" aria-label="Delete panel">🗑️ Delete</button>
                            </div>
                        </div>
                    `;
                }).join('');
                return `<div class="dept-group" style="margin-bottom:14px;">
                    <div style="font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--lc-muted);font-weight:700;padding:6px 2px;">📂 ${deptName} <span style="font-weight:400">(${byDept[deptName].length})</span></div>
                    ${deptPanels}
                </div>`;
            }).join('');
        }

        var specimenCatalogue = { sample: [], container: [] };
        async function loadSpecimenCatalogue() {
            try {
                specimenCatalogue = await window.lcApiFetch('/config/specimen-catalogue');
            } catch (e) { /* keep defaults below */ }
            fillSpecimenLists();
        }
        function fillSpecimenLists() {
            var fill = function (id, entries) {
                var el = document.getElementById(id);
                if (!el) return;
                el.innerHTML = (entries || []).filter(function (x) { return x.active !== false; })
                    .map(function (x) { return '<option value="' + escapeHtml(x.name) + '">'; }).join('');
            };
            fill('sampleTypeList', specimenCatalogue.sample);
            fill('containerList', specimenCatalogue.container);
            renderSpecimenCatalogue();
        }
        window.addSpecimenCatalogueEntry = function (kind) {
            var label = kind === 'sample' ? 'sample type' : 'specimen container';
            var ask = window.lcPrompt || function (m, cb) { cb(prompt(m)); };
            ask('New ' + label + ' name (e.g. ' +
                (kind === 'sample' ? 'Pleural Fluid' : 'SST Tube') + '):', async function (name) {
                if (!name || !String(name).trim()) return;
                ask('Optional code / colour / additive (leave blank if none):', async function (extra) {
                    try {
                        var r = await window.lcApiFetch('/config/specimen-catalogue', {
                            method: 'POST',
                            body: JSON.stringify({ kind: kind, name: String(name).trim(),
                                additive: kind === 'container' ? String(extra || '') : '',
                                description: kind === 'sample' ? String(extra || '') : '' })
                        });
                        specimenCatalogue = r.catalogue; fillSpecimenLists();
                        document.getElementById(kind === 'sample' ? 'panelSpecimen' : 'panelContainer')
                            .value = r.entry.name;
                        showToast('Added ' + r.entry.name + ' — it will appear for every new panel.', 'success');
                    } catch (e) { showToast(e.message || 'Could not add entry.', 'error'); }
                });
            });
        };
        window.toggleSpecimenCatalogueEntry = async function (id, active) {
            try {
                var r = await window.lcApiFetch('/config/specimen-catalogue/' + encodeURIComponent(id), {
                    method: 'PUT', body: JSON.stringify({ active: active }) });
                specimenCatalogue = r.catalogue; fillSpecimenLists();
                showToast(active ? 'Entry reactivated.' : 'Entry deactivated — old panels keep their value.', 'success');
            } catch (e) { showToast(e.message || 'Could not update entry.', 'error'); }
        };
        function renderSpecimenCatalogue() {
            var host = document.getElementById('specimenCatalogueList');
            if (!host) return;
            var section = function (title, entries) {
                return '<h3 style="margin:16px 0 8px">' + title + ' (' + entries.length + ')</h3>' +
                  '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px">' +
                  entries.map(function (x) {
                    return '<div style="border:1px solid var(--lc-border);border-radius:10px;padding:10px;' +
                      (x.active === false ? 'opacity:.55' : '') + '"><strong>' + escapeHtml(x.name) + '</strong>' +
                      (x.custom ? ' <span style="font-size:10px;background:#E6F2F0;border-radius:8px;padding:1px 6px">custom</span>' : '') +
                      (x.active === false ? ' <span style="font-size:10px;background:#FDECEA;border-radius:8px;padding:1px 6px">inactive</span>' : '') +
                      ((x.additive || x.description || x.colour) ? '<div style="font-size:11px;color:var(--lc-muted)">' +
                        escapeHtml([x.colour, x.additive, x.description].filter(Boolean).join(' · ')) + '</div>' : '') +
                      (x.id ? '<div style="margin-top:6px"><button type="button" class="btn btn-sm" onclick="toggleSpecimenCatalogueEntry(\'' +
                        x.id + '\',' + (x.active === false ? 'true' : 'false') + ')">' +
                        (x.active === false ? 'Reactivate' : 'Deactivate') + '</button></div>' : '') +
                      '</div>';
                  }).join('') + '</div>';
            };
            host.innerHTML = section('Sample Types', specimenCatalogue.sample || []) +
                             section('Specimen Containers', specimenCatalogue.container || []);
        }
        loadSpecimenCatalogue();

        function showCreatePanel() {
            panelTests = [];
            document.getElementById('panelModalTitle').textContent = 'Create Panel';
            document.getElementById('panelName').value = '';
            document.getElementById('panelCode').value = '';
            document.getElementById('panelDesc').value = '';
            document.getElementById('panelDefaultComment').value = '';
            document.getElementById('panelResultType').value = 'quantitative';
            document.getElementById('panelSpecimen').value = 'Whole Blood';
            document.getElementById('panelContainer').value = 'EDTA Tube';
            document.getElementById('panelName-error').textContent = '';
            document.getElementById('panelName-error').className = 'lc-validation-message';
            delete document.getElementById('panelModal').dataset.editingId;
            document.getElementById('panelLoinc').value = '';
            document.getElementById('panelSnomed').value = '';
            document.getElementById('panelTatHours').value = '';
            document.getElementById('panelTatUnit').value = 'hours';
            populateUnitSelect();
            populateCategorySelects();
            document.getElementById('newTestUnit').value = '';
            document.getElementById('newTestName').value = '';
            document.getElementById('newTestCode').value = '';
            document.getElementById('newTestResultType').value = 'numeric';
            const optList = document.getElementById('newTestOptionsList');
            if (optList) optList.innerHTML = '';
            const nvList = document.getElementById('newTestNormalValuesList');
            if (nvList) nvList.innerHTML = '';
            const dcl = document.getElementById('newTestDualCodedList');
            if (dcl) dcl.innerHTML = '';
            ['newTestNumericMin','newTestNumericMax','newTestNumericCriticalLow','newTestNumericCriticalHigh'].forEach(id => {
                const el = document.getElementById(id); if (el) el.value = '';
            });
            document.getElementById('newTestOptionsWrap').style.display = 'none';
            document.getElementById('newTestFreeTextWrap').style.display = 'none';
            document.getElementById('newTestDualWrap').style.display = 'none';
            renderPanelTestList();
            document.getElementById('panelModal').classList.add('active');
            setTimeout(() => document.getElementById('panelName').focus(), 100);
        }

        function editPanel(id) {
            const p = panels.find(panel => panel.id === id);
            if (!p) return;
            document.getElementById('panelModal').dataset.editingId = id;
            panelTests = p.tests.map(t => ({ ...t }));
            document.getElementById('panelModalTitle').textContent = 'Edit Panel';
            document.getElementById('panelName').value = p.name;
            document.getElementById('panelCode').value = p.code;
            document.getElementById('panelDesc').value = p.description || '';
            document.getElementById('panelDefaultComment').value = p.defaultComment || '';
            document.getElementById('panelResultType').value = p.resultType;
            document.getElementById('panelSpecimen').value = p.specimenType;
            document.getElementById('panelContainer').value = p.container;
            document.getElementById('panelName-error').textContent = '';
            document.getElementById('panelName-error').className = 'lc-validation-message';
            document.getElementById('panelLoinc').value = p.loincCode || '';
            document.getElementById('panelSnomed').value = p.snomedCode || '';
            document.getElementById('panelTatHours').value = (p.tatValue != null ? p.tatValue : p.tatHours) != null ? (p.tatValue != null ? p.tatValue : p.tatHours) : '';
            document.getElementById('panelTatUnit').value = p.tatUnit === 'minutes' ? 'minutes' : 'hours';
            populateUnitSelect();
            populateCategorySelects();
            document.getElementById('panelCategory').value = p.categoryId;
            document.getElementById('newTestUnit').value = '';
            document.getElementById('newTestName').value = '';
            document.getElementById('newTestCode').value = '';
            document.getElementById('newTestResultType').value = 'numeric';
            const optList = document.getElementById('newTestOptionsList');
            if (optList) optList.innerHTML = '';
            const nvList = document.getElementById('newTestNormalValuesList');
            if (nvList) nvList.innerHTML = '';
            const dcl = document.getElementById('newTestDualCodedList');
            if (dcl) dcl.innerHTML = '';
            ['newTestNumericMin','newTestNumericMax','newTestNumericCriticalLow','newTestNumericCriticalHigh'].forEach(id => {
                const el = document.getElementById(id); if (el) el.value = '';
            });
            document.getElementById('newTestOptionsWrap').style.display = 'none';
            document.getElementById('newTestFreeTextWrap').style.display = 'none';
            document.getElementById('newTestDualWrap').style.display = 'none';
            renderPanelTestList();
            document.getElementById('panelModal').classList.add('active');
            setTimeout(() => document.getElementById('panelName').focus(), 100);
        }

        function toggleResultTypeFields() {}

        /* CODE GENERATION */
        function makeCodeBase(name, fallback = 'TEST') {
            const words = String(name || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').split(/\s+/).filter(Boolean);
            if (!words.length) return fallback;
            let code = words.length === 1 ? words[0].slice(0, 6) : words.map(w => w[0]).join('').slice(0, 6);
            if (code.length < 2) code = words[0].slice(0, 6);
            return code || fallback;
        }

        function nextUniqueCode(base, existingCodes, prefixLength = 3) {
            const cleanBase = String(base || 'TEST').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'TEST';
            const used = new Set(existingCodes.map(x => String(x || '').toUpperCase()));
            if (!used.has(cleanBase)) return cleanBase;
            let n = 2;
            while (used.has(`${cleanBase}${n}`)) n++;
            return `${cleanBase}${n}`;
        }

        function generatePanelCode() {
            const name = document.getElementById('panelName')?.value || '';
            if (!name) return;
            const isEdit = document.getElementById('panelModalTitle')?.textContent.includes('Edit');
            if (isEdit) return;
            const used = panels.map(p => p.code);
            document.getElementById('panelCode').value = nextUniqueCode(makeCodeBase(name, 'PANEL'), used);
        }

        function generateTestCode() {
            const name = document.getElementById('newTestName')?.value || '';
            if (!name) { document.getElementById('newTestCode').value = ''; return; }
            const used = [
                ...tests.map(t => t.code),
                ...panels.flatMap(p => (p.tests || []).map(t => t.code)),
                ...panelTests.map(t => t.code)
            ];
            document.getElementById('newTestCode').value = nextUniqueCode(makeCodeBase(name, 'TEST'), used);
        }

        /* =========================================================
           NEW-TEST OPTION ROWS (coded + dual)
        ========================================================= */
        function addNewTestOptionRow(value, role) {
            const wrap = document.getElementById('newTestOptionsList');
            if (!wrap) return;
            const r = window.lcResultValues ? window.lcResultValues.normalizeRole(role) : (role === 'normal' ? 'normal' : role === 'abnormal' ? 'abnormal' : 'neutral');
            wrap.appendChild(buildRoleRow({
                value: value,
                role: r,
                valueClass: 'new-test-option-value',
                roleClass: 'new-test-option-role',
                placeholder: 'e.g. Positive'
            }));
        }

        function addNewDualCodedRow(value, role) {
            const wrap = document.getElementById('newTestDualCodedList');
            if (!wrap) return;
            const r = window.lcResultValues ? window.lcResultValues.normalizeRole(role) : (role === 'normal' ? 'normal' : role === 'abnormal' ? 'abnormal' : 'neutral');
            wrap.appendChild(buildRoleRow({
                value: value,
                role: r,
                valueClass: 'new-test-dual-coded-value',
                roleClass: 'new-test-dual-coded-role',
                placeholder: 'e.g. Occasional'
            }));
        }

        function buildRoleRow(opts) {
            const row = document.createElement('div');
            row.className = 'option-row';
            row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px;';

            const input = document.createElement('input');
            input.type = 'text';
            input.placeholder = opts.placeholder || 'Value';
            input.value = opts.value || '';
            input.className = opts.valueClass;
            input.style.cssText = 'flex:1;padding:6px 10px;border:1px solid var(--lc-border);border-radius:5px;font-size:12px;';

            const roleSelect = document.createElement('select');
            roleSelect.className = opts.roleClass;
            roleSelect.style.cssText = 'width:120px;padding:6px 8px;border:1px solid var(--lc-border);border-radius:5px;font-size:11px;font-weight:600;background:#fff;';
            roleSelect.innerHTML =
                '<option value="normal">Normal</option>' +
                '<option value="abnormal">Abnormal</option>' +
                '<option value="neutral">No flag (neutral)</option>';
            roleSelect.value = opts.role;

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.textContent = '✕';
            remove.style.cssText = 'background:none;border:none;color:#B3261E;cursor:pointer;font-size:16px;padding:0 6px;';
            remove.onclick = function () { row.remove(); };

            row.appendChild(input);
            row.appendChild(roleSelect);
            row.appendChild(remove);
            return row;
        }

        /* =========================================================
           FREE-TEXT NORMAL VALUE ROWS
        ========================================================= */
        function addNewNormalValueRow(value) {
            const wrap = document.getElementById('newTestNormalValuesList');
            if (!wrap) return;
            wrap.appendChild(buildNormalRow(value, 'new-test-normal-value'));
        }

        function buildNormalRow(value, cls) {
            const row = document.createElement('div');
            row.className = 'normal-value-row';
            row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px;';

            const input = document.createElement('input');
            input.type = 'text';
            input.placeholder = 'e.g. Not seen / None / Negative';
            input.value = value || '';
            input.className = cls;
            input.style.cssText = 'flex:1;padding:6px 10px;border:1px solid var(--lc-border);border-radius:5px;font-size:12px;';

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.textContent = '✕';
            remove.style.cssText = 'background:none;border:none;color:#B3261E;cursor:pointer;font-size:16px;padding:0 6px;';
            remove.onclick = function () { row.remove(); };

            row.appendChild(input);
            row.appendChild(remove);
            return row;
        }

        function collectNormalValues() {
            const rows = document.querySelectorAll('#newTestNormalValuesList .normal-value-row');
            const values = [];
            rows.forEach(function (row) {
                const v = (row.querySelector('.new-test-normal-value')?.value || '').trim();
                if (v) values.push(v);
            });
            return values;
        }

        /* =========================================================
           MODE TOGGLE — for the ADD-NEW-TEST form
        ========================================================= */
        function toggleNewTestOptions() {
            const rt = document.getElementById('newTestResultType').value;
            const codedWrap = document.getElementById('newTestOptionsWrap');
            const freeWrap  = document.getElementById('newTestFreeTextWrap');
            const dualWrap  = document.getElementById('newTestDualWrap');

            if (codedWrap) codedWrap.style.display = 'none';
            if (freeWrap)  freeWrap.style.display  = 'none';
            if (dualWrap)  dualWrap.style.display  = 'none';

            if (rt === 'coded') {
                if (codedWrap) codedWrap.style.display = 'block';
                const list = document.getElementById('newTestOptionsList');
                if (list && list.children.length === 0) {
                    addNewTestOptionRow('Negative', 'normal');
                    addNewTestOptionRow('Positive', 'abnormal');
                    addNewTestOptionRow('Invalid', 'neutral');
                }
            } else if (rt === 'freeText') {
                if (freeWrap) freeWrap.style.display = 'block';
                const list = document.getElementById('newTestNormalValuesList');
                if (list && list.children.length === 0) {
                    addNewNormalValueRow('');
                }
            } else if (rt === 'dual') {
                if (dualWrap) dualWrap.style.display = 'block';
                const codedList = document.getElementById('newTestDualCodedList');
                if (codedList && codedList.children.length === 0) {
                    addNewDualCodedRow('None', 'normal');
                    addNewDualCodedRow('Occasional', 'normal');
                    addNewDualCodedRow('Few', 'normal');
                    addNewDualCodedRow('Moderate', 'abnormal');
                    addNewDualCodedRow('Many', 'abnormal');
                }
            }
        }

        function collectNewTestOptions() {
            const rows = document.querySelectorAll('#newTestOptionsList .option-row');
            const options = [];
            rows.forEach(function (row) {
                const val = (row.querySelector('.new-test-option-value')?.value || '').trim();
                const role = row.querySelector('.new-test-option-role')?.value || 'abnormal';
                if (val) options.push({ value: val, role: role });
            });
            return { options };
        }

        function collectNewDualCoded() {
            const rows = document.querySelectorAll('#newTestDualCodedList .option-row');
            const options = [];
            rows.forEach(function (row) {
                const val = (row.querySelector('.new-test-dual-coded-value')?.value || '').trim();
                const role = row.querySelector('.new-test-dual-coded-role')?.value || 'abnormal';
                if (val) options.push({ value: val, role: role });
            });
            return options;
        }

        /* =========================================================
           EDIT-EXISTING-TEST OPTION ROWS
        ========================================================= */
        function addEditTestOptionRow(value, role) {
            const wrap = document.getElementById('editTestOptionsList');
            if (!wrap) return;
            const r = window.lcResultValues ? window.lcResultValues.normalizeRole(role) : (role === 'normal' ? 'normal' : role === 'abnormal' ? 'abnormal' : 'neutral');
            wrap.appendChild(buildRoleRow({
                value: value,
                role: r,
                valueClass: 'edit-test-option-value',
                roleClass: 'edit-test-option-role',
                placeholder: 'e.g. Positive'
            }));
        }

        function addEditDualCodedRow(value, role) {
            const wrap = document.getElementById('editTestDualCodedList');
            if (!wrap) return;
            const r = window.lcResultValues ? window.lcResultValues.normalizeRole(role) : (role === 'normal' ? 'normal' : role === 'abnormal' ? 'abnormal' : 'neutral');
            wrap.appendChild(buildRoleRow({
                value: value,
                role: r,
                valueClass: 'edit-test-dual-coded-value',
                roleClass: 'edit-test-dual-coded-role',
                placeholder: 'e.g. Occasional'
            }));
        }

        function addEditNormalValueRow(value) {
            const wrap = document.getElementById('editTestNormalValuesList');
            if (!wrap) return;
            wrap.appendChild(buildNormalRow(value, 'edit-test-normal-value'));
        }

        function collectEditTestOptions() {
            const rows = document.querySelectorAll('#editTestOptionsList .option-row');
            const options = [];
            rows.forEach(function (row) {
                const val = (row.querySelector('.edit-test-option-value')?.value || '').trim();
                const role = row.querySelector('.edit-test-option-role')?.value || 'abnormal';
                if (val) options.push({ value: val, role: role });
            });
            return { options };
        }

        function collectEditDualCoded() {
            const rows = document.querySelectorAll('#editTestDualCodedList .option-row');
            const options = [];
            rows.forEach(function (row) {
                const val = (row.querySelector('.edit-test-dual-coded-value')?.value || '').trim();
                const role = row.querySelector('.edit-test-dual-coded-role')?.value || 'abnormal';
                if (val) options.push({ value: val, role: role });
            });
            return options;
        }

        function collectEditNormalValues() {
            const rows = document.querySelectorAll('#editTestNormalValuesList .normal-value-row');
            const values = [];
            rows.forEach(function (row) {
                const v = (row.querySelector('.edit-test-normal-value')?.value || '').trim();
                if (v) values.push(v);
            });
            return values;
        }

        function toggleEditTestOptions() {
            const rt = document.getElementById('editTestResultType').value;
            const codedWrap = document.getElementById('editTestOptionsWrap');
            const freeWrap  = document.getElementById('editTestFreeTextWrap');
            const dualWrap  = document.getElementById('editTestDualWrap');

            if (codedWrap) codedWrap.style.display = 'none';
            if (freeWrap)  freeWrap.style.display  = 'none';
            if (dualWrap)  dualWrap.style.display  = 'none';

            if (rt === 'coded') {
                if (codedWrap) codedWrap.style.display = 'block';
                const list = document.getElementById('editTestOptionsList');
                if (list && list.children.length === 0) {
                    addEditTestOptionRow('Negative', 'normal');
                    addEditTestOptionRow('Positive', 'abnormal');
                    addEditTestOptionRow('Invalid', 'neutral');
                }
            } else if (rt === 'freeText') {
                if (freeWrap) freeWrap.style.display = 'block';
                const list = document.getElementById('editTestNormalValuesList');
                if (list && list.children.length === 0) {
                    addEditNormalValueRow('');
                }
            } else if (rt === 'dual') {
                if (dualWrap) dualWrap.style.display = 'block';
                const codedList = document.getElementById('editTestDualCodedList');
                if (codedList && codedList.children.length === 0) {
                    addEditDualCodedRow('None', 'normal');
                    addEditDualCodedRow('Occasional', 'normal');
                    addEditDualCodedRow('Few', 'normal');
                    addEditDualCodedRow('Moderate', 'abnormal');
                    addEditDualCodedRow('Many', 'abnormal');
                }
            }
        }

        function populateEditUnitSelect(selectedValue = '') {
            const select = document.getElementById('editTestUnit');
            if (!select) return;
            const previous = selectedValue || select.value || '';
            const sorted = [...units].sort((a, b) => a.symbol.localeCompare(b.symbol));
            select.innerHTML = '<option value="">No unit</option>' + sorted.map(u =>
                `<option value="${escapeHtml(u.symbol)}">${escapeHtml(u.symbol)} — ${escapeHtml(u.name)}</option>`
            ).join('');
            if ([...select.options].some(o => o.value === previous)) select.value = previous;
        }

        function openEditPanelTest(index) {
            if (!panelTests[index]) { showToast('Test not found', 'error'); return; }
            editingPanelTestIndex = index;
            const t = panelTests[index];

            document.getElementById('editTestName').value = t.name || '';
            document.getElementById('editTestCode').value = t.code || '';
            populateEditUnitSelect(t.unit || '');

            const mode = t.resultMode || (t.resultType === 'quantitative' ? 'numeric' : 'coded');
            document.getElementById('editTestResultType').value = mode;

            const codedList = document.getElementById('editTestOptionsList');
            if (codedList) codedList.innerHTML = '';
            if (mode === 'coded') {
                const opts = Array.isArray(t.allowedValues) && t.allowedValues.length
                    ? t.allowedValues
                    : (t.possibleValues || []).map(v => ({
                        value: v,
                        role: (Array.isArray(t.normalValues) && t.normalValues.includes(v))
                                ? 'normal'
                                : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
                    }));
                opts.forEach(o => addEditTestOptionRow(o.value, o.role));
            }

            const freeList = document.getElementById('editTestNormalValuesList');
            if (freeList) freeList.innerHTML = '';
            if (mode === 'freeText') {
                (t.normalValues || []).forEach(v => addEditNormalValueRow(v));
            }

            // Dual
            const dualCodedList = document.getElementById('editTestDualCodedList');
            if (dualCodedList) dualCodedList.innerHTML = '';
            if (mode === 'dual') {
                document.getElementById('editTestPrimaryMode').value = t.primaryMode === 'coded' ? 'coded' : 'numeric';
                const nr = t.numericRange || t;
                document.getElementById('editTestNumericMin').value = nr.min != null ? nr.min : '';
                document.getElementById('editTestNumericMax').value = nr.max != null ? nr.max : '';
                document.getElementById('editTestNumericCriticalLow').value = nr.criticalLow != null ? nr.criticalLow : '';
                document.getElementById('editTestNumericCriticalHigh').value = nr.criticalHigh != null ? nr.criticalHigh : '';
                const coded = Array.isArray(t.codedOptions) ? t.codedOptions : [];
                coded.forEach(o => addEditDualCodedRow(o.value, o.role));
                if (coded.length === 0) {
                    addEditDualCodedRow('None', 'normal');
                    addEditDualCodedRow('Occasional', 'normal');
                    addEditDualCodedRow('Few', 'normal');
                    addEditDualCodedRow('Moderate', 'abnormal');
                    addEditDualCodedRow('Many', 'abnormal');
                }
            }

            document.getElementById('editTestOptionsWrap').style.display = 'none';
            document.getElementById('editTestFreeTextWrap').style.display = 'none';
            document.getElementById('editTestDualWrap').style.display = 'none';
            if (mode === 'coded') document.getElementById('editTestOptionsWrap').style.display = 'block';
            if (mode === 'freeText') document.getElementById('editTestFreeTextWrap').style.display = 'block';
            if (mode === 'dual') document.getElementById('editTestDualWrap').style.display = 'block';

            document.getElementById('editTestName-error').textContent = '';
            document.getElementById('editTestName-error').className = 'lc-validation-message';
            document.getElementById('editTestModal').classList.add('active');
            setTimeout(() => document.getElementById('editTestName').focus(), 100);
        }

        function saveEditedPanelTest() {
            if (editingPanelTestIndex == null || !panelTests[editingPanelTestIndex]) {
                showToast('No test selected for editing', 'error');
                return;
            }
            const name = document.getElementById('editTestName').value.trim();
            const code = document.getElementById('editTestCode').value.trim().toUpperCase();
            const unit = document.getElementById('editTestUnit').value.trim();
            const mode = document.getElementById('editTestResultType').value;

            if (!name) { showToast('Test name is required', 'error'); document.getElementById('editTestName').focus(); return; }
            if (!code) { showToast('Test code is required', 'error'); return; }

            const t = panelTests[editingPanelTestIndex];
            // Clear old shape
            delete t.allowedValues;
            delete t.possibleValues;
            delete t.normalValues;
            delete t.numericRange;
            delete t.codedOptions;
            delete t.primaryMode;

            t.name = name;
            t.code = code;
            t.unit = unit || '';

            if (mode === 'numeric') {
                t.resultMode = 'numeric';
                t.resultType = 'quantitative';
            } else if (mode === 'coded') {
                const { options } = collectEditTestOptions();
                if (options.length < 1) { showToast('Add at least 1 allowed value for a coded test', 'error'); return; }
                t.resultMode = 'coded';
                t.resultType = 'qualitative';
                t.allowedValues = options;
                t.possibleValues = options.map(o => o.value);
                t.normalValues = options.filter(o => o.role === 'normal').map(o => o.value);
            } else if (mode === 'freeText') {
                const normals = collectEditNormalValues();
                // Expected normal values are optional: none = no auto flag.
                t.resultMode = 'freeText';
                t.resultType = 'qualitative';
                t.normalValues = normals;
            } else if (mode === 'dual') {
                const codedOptions = collectEditDualCoded();
                if (codedOptions.length < 1) { showToast('Add at least 1 coded value for a dual-mode test', 'error'); return; }
                const minRaw = document.getElementById('editTestNumericMin').value;
                const maxRaw = document.getElementById('editTestNumericMax').value;
                const cLowRaw = document.getElementById('editTestNumericCriticalLow').value;
                const cHighRaw = document.getElementById('editTestNumericCriticalHigh').value;
                if (minRaw === '' && maxRaw === '' && !codedOptions.length) {
                    showToast('Dual-mode test needs a numeric Min/Max or coded values', 'error');
                    return;
                }
                const dualNums = [minRaw, maxRaw, cLowRaw, cHighRaw].map(v => v === '' ? null : Number(v));
                if (dualNums.some(v => v != null && !Number.isFinite(v)) ||
                    (dualNums[0] != null && dualNums[1] != null && dualNums[0] > dualNums[1])) {
                    showToast('Check the numeric range: minimum must not be greater than maximum', 'error');
                    return;
                }
                const primaryMode = document.getElementById('editTestPrimaryMode').value === 'coded' ? 'coded' : 'numeric';
                t.resultMode = 'dual';
                t.resultType = 'qualitative';
                t.primaryMode = primaryMode;
                t.numericRange = {
                    min: minRaw === '' ? null : Number(String(minRaw).replace(/,/g, '')),
                    max: maxRaw === '' ? null : Number(String(maxRaw).replace(/,/g, '')),
                    criticalLow: cLowRaw === '' ? null : Number(String(cLowRaw).replace(/,/g, '')),
                    criticalHigh: cHighRaw === '' ? null : Number(String(cHighRaw).replace(/,/g, ''))
                };
                t.codedOptions = codedOptions;
            }

            renderPanelTestList();
            if (window.lcUnsaved) {
              window.lcUnsaved.clear('test-parameter');
              window.lcUnsaved.markDirty('test-panel');
            }
            closeModal('editTestModal');
            showToast('Test updated');
            editingPanelTestIndex = null;
        }

        /* =========================================================
           ADD / REMOVE / REORDER PANEL TESTS
        ========================================================= */
        function addTestToPanel() {
            const name = document.getElementById('newTestName').value.trim();
            const code = document.getElementById('newTestCode').value.trim().toUpperCase() ||
                nextUniqueCode(makeCodeBase(name, 'TEST'), [...tests.map(t => t.code), ...panels.flatMap(p => (p.tests || []).map(t => t.code)), ...panelTests.map(t => t.code)]);
            const unit = document.getElementById('newTestUnit').value.trim();
            const resultMode = document.getElementById('newTestResultType').value || 'numeric';

            if (!name) { showToast('Test name is required', 'error'); document.getElementById('newTestName').focus(); return; }
            if (!code) { showToast('Test code is required', 'error'); return; }

            const testRecord = {
                name,
                code,
                unit: unit || '',
                resultMode: resultMode,
                resultType: resultMode === 'numeric' ? 'quantitative'
                          : (resultMode === 'dual' ? 'qualitative' : 'qualitative'),
                required: true,
                flaggingEnabled: true
            };

            if (resultMode === 'coded') {
                const { options } = collectNewTestOptions();
                if (options.length < 1) { showToast('Add at least 1 allowed value for a coded test', 'error'); return; }
                testRecord.allowedValues = options;
                testRecord.possibleValues = options.map(o => o.value);
                testRecord.normalValues = options.filter(o => o.role === 'normal').map(o => o.value);
            } else if (resultMode === 'freeText') {
                const normals = collectNormalValues();
                // Expected normal values are optional: none = no auto flag.
                testRecord.normalValues = normals;
            } else if (resultMode === 'dual') {
                const codedOptions = collectNewDualCoded();
                if (codedOptions.length < 1) { showToast('Add at least 1 coded value for a dual-mode test', 'error'); return; }
                const minRaw = document.getElementById('newTestNumericMin').value;
                const maxRaw = document.getElementById('newTestNumericMax').value;
                const cLowRaw = document.getElementById('newTestNumericCriticalLow').value;
                const cHighRaw = document.getElementById('newTestNumericCriticalHigh').value;
                if (minRaw === '' && maxRaw === '' && !codedOptions.length) {
                    showToast('Dual-mode test needs a numeric Min/Max or coded values', 'error');
                    return;
                }
                const dualNums = [minRaw, maxRaw, cLowRaw, cHighRaw].map(v => v === '' ? null : Number(v));
                if (dualNums.some(v => v != null && !Number.isFinite(v)) ||
                    (dualNums[0] != null && dualNums[1] != null && dualNums[0] > dualNums[1])) {
                    showToast('Check the numeric range: minimum must not be greater than maximum', 'error');
                    return;
                }
                testRecord.primaryMode = document.getElementById('newTestPrimaryMode').value === 'coded' ? 'coded' : 'numeric';
                testRecord.numericRange = {
                    min: minRaw === '' ? null : Number(String(minRaw).replace(/,/g, '')),
                    max: maxRaw === '' ? null : Number(String(maxRaw).replace(/,/g, '')),
                    criticalLow: cLowRaw === '' ? null : Number(String(cLowRaw).replace(/,/g, '')),
                    criticalHigh: cHighRaw === '' ? null : Number(String(cHighRaw).replace(/,/g, ''))
                };
                testRecord.codedOptions = codedOptions;
            }

            panelTests.push(testRecord);

            // Reset the add-test form
            document.getElementById('newTestName').value = '';
            document.getElementById('newTestCode').value = '';
            document.getElementById('newTestUnit').value = '';
            document.getElementById('newTestResultType').value = 'numeric';
            const optList = document.getElementById('newTestOptionsList');
            if (optList) optList.innerHTML = '';
            const nvList = document.getElementById('newTestNormalValuesList');
            if (nvList) nvList.innerHTML = '';
            const dcl = document.getElementById('newTestDualCodedList');
            if (dcl) dcl.innerHTML = '';
            ['newTestNumericMin','newTestNumericMax','newTestNumericCriticalLow','newTestNumericCriticalHigh'].forEach(id => {
                const el = document.getElementById(id); if (el) el.value = '';
            });
            document.getElementById('newTestOptionsWrap').style.display = 'none';
            document.getElementById('newTestFreeTextWrap').style.display = 'none';
            document.getElementById('newTestDualWrap').style.display = 'none';

            renderPanelTestList();
            showToast(name + ' added (' + resultMode + ')');
            setTimeout(() => document.getElementById('newTestName').focus(), 100);
        }

        function removeTestFromPanel(index) { panelTests.splice(index, 1); renderPanelTestList(); }
        var dragPanelTestIndex = null;
        function panelTestDragStart(e, index) { dragPanelTestIndex = index; try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(index)); } catch (err) {} }
        function panelTestDragOver(e, index) { e.preventDefault(); try { e.dataTransfer.dropEffect = 'move'; } catch (err) {} if (e.currentTarget) e.currentTarget.classList.add('drag-over'); }
        function panelTestDragLeave(e) { if (e.currentTarget) e.currentTarget.classList.remove('drag-over'); }
        function panelTestDrop(e, index) {
            e.preventDefault();
            if (e.currentTarget) e.currentTarget.classList.remove('drag-over');
            var from = dragPanelTestIndex;
            if (from === null || from === index || from < 0 || from >= panelTests.length) { dragPanelTestIndex = null; return; }
            var item = panelTests.splice(from, 1)[0];
            panelTests.splice(index, 0, item);
            dragPanelTestIndex = null;
            renderPanelTestList();
        }
        function panelTestDragEnd(e) {
            dragPanelTestIndex = null;
            document.querySelectorAll('.drag-over').forEach(function (el) { el.classList.remove('drag-over'); });
        }
        function toggleTestRequired(index) { panelTests[index].required = !panelTests[index].required; renderPanelTestList(); }

        function editPanelTestOptions(index) {
            openEditPanelTest(index);
        }

        function escapeHtml(value) {
            return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' } [char]));
        }

        function renderPanelTestList() {
            const list = document.getElementById('panelTestList');
            const header = `<div class="test-list-item header test-list-item-6">
                <span>#</span><span>Test Name</span><span>Code</span><span>Type</span>
                <span class="hide-mobile">Unit / Options</span><span></span></div>`;

            if (panelTests.length === 0) {
                list.innerHTML = header +
                    `<div style="padding:20px;text-align:center;color:#858985;font-size:12px;">
                        No tests added yet. Example: Parasite Density (Numeric), Malaria RDT (Coded), Species (Free text), Epithelial Cells (Dual).
                    </div>`;
                return;
            }

            list.innerHTML = header + panelTests.map((t, i) => {
                const mode = t.resultMode || (t.resultType === 'quantitative' ? 'numeric' : 'coded');
                let typeBadge, detail;

                if (mode === 'numeric') {
                    typeBadge = '<span class="result-type-badge badge-quantitative">Numeric</span>';
                    detail = t.unit ? escapeHtml(t.unit) : '—';
                } else if (mode === 'coded') {
                    typeBadge = '<span class="result-type-badge badge-qualitative">Coded</span>';
                    const rawOpts = Array.isArray(t.allowedValues) && t.allowedValues.length
                        ? t.allowedValues
                        : (t.possibleValues || []).map(v => ({
                            value: v,
                            role: (Array.isArray(t.normalValues) && t.normalValues.includes(v))
                                    ? 'normal'
                                    : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
                        }));
                    detail = rawOpts.length
                        ? rawOpts.map(o => {
                            const bg = o.role === 'normal' ? 'background:#e6f0e8;color:#2B7A4B;font-weight:700;'
                                     : (o.role === 'neutral' || o.role === 'ignore') ? 'background:#eef0f2;color:#5F5B75;'
                                     : 'background:#FBE9E7;color:#842029;';
                            const mark = o.role === 'normal' ? ' ✓' : (o.role === 'neutral' || o.role === 'ignore') ? ' (no flag)' : '';
                            return `<span style="display:inline-block;padding:1px 6px;margin:1px 2px;border-radius:8px;font-size:9px;${bg}">${escapeHtml(o.value)}${mark}</span>`;
                        }).join('')
                        : 'No values';
                } else if (mode === 'freeText') {
                    typeBadge = '<span class="result-type-badge badge-categorical">Free text</span>';
                    const normals = Array.isArray(t.normalValues) ? t.normalValues : [];
                    detail = normals.length
                        ? '<span style="font-size:10px;color:#2B7A4B;font-weight:600;">Normal: ' +
                          normals.map(escapeHtml).join(', ') + '</span>'
                        : '<span style="font-size:10px;color:#5F5B75;">No expected normal — no auto flag</span>';
                } else { // dual
                    typeBadge = '<span class="result-type-badge badge-dual">Dual</span>';
                    const nr = t.numericRange || {};
                    const coded = Array.isArray(t.codedOptions) ? t.codedOptions : [];
                    const numText = (nr.min != null || nr.max != null)
                        ? (nr.min != null && nr.max != null
                            ? nr.min + ' – ' + nr.max
                            : (nr.min != null ? '≥ ' + nr.min : '≤ ' + nr.max))
                          + (t.unit ? ' ' + escapeHtml(t.unit) : '')
                        : '';
                    const codedText = coded.filter(o => o.role === 'normal').map(o => escapeHtml(o.value)).join(' / ');
                    const parts = [];
                    if (numText) parts.push('🔢 ' + numText);
                    if (codedText) parts.push('🔤 ' + codedText);
                    detail = parts.length
                        ? '<span style="font-size:10px;color:#1E7A46;">' + parts.join(' · ') + '</span>'
                        : '<span style="font-size:10px;color:#8a2a22;">No branches set</span>';
                }

                return `<div class="test-list-item test-list-item-6" draggable="true" data-index="${i}"
                     ondragstart="panelTestDragStart(event, ${i})"
                     ondragover="panelTestDragOver(event, ${i})"
                     ondragleave="panelTestDragLeave(event)"
                     ondrop="panelTestDrop(event, ${i})"
                     ondragend="panelTestDragEnd(event)"
                     title="Drag to reorder">
                    <span>${i + 1} ⋮⋮</span>
                    <span><strong>${escapeHtml(t.name)}</strong></span>
                    <span>${escapeHtml(t.code)}</span>
                    <span>${typeBadge}</span>
                    <span class="hide-mobile" style="font-size:11px">${detail}</span>
                    <span style="display:flex;justify-content:flex-end;gap:2px;">
                        <button class="edit-row-btn" title="Edit this test" onclick="openEditPanelTest(${i})">✏️</button>
                        <button class="remove-btn" title="Remove this test" onclick="removeTestFromPanel(${i})">✕</button>
                    </span>
                </div>`;
            }).join('');
        }

        async function savePanel() {
            const name = document.getElementById('panelName').value.trim();
            const code = document.getElementById('panelCode').value.trim().toUpperCase();
            const categoryId = document.getElementById('panelCategory').value;
            const description = document.getElementById('panelDesc').value.trim();
            const defaultComment = document.getElementById('panelDefaultComment').value.trim().slice(0, 1000);
            const resultType = document.getElementById('panelResultType').value;
            const specimenType = document.getElementById('panelSpecimen').value;
            const container = document.getElementById('panelContainer').value;

            if (!name) { showToast('Panel name is required', 'error'); document.getElementById('panelName').focus(); return; }
            if (!code) { showToast('Panel code is required', 'error'); return; }
            if (!categoryId) { showToast('Please select a category', 'error'); return; }
            if (panelTests.length === 0) { showToast('Add at least one test to the panel', 'error'); return; }

            const loincCode = (document.getElementById('panelLoinc').value || '').trim();
            const snomedCode = (document.getElementById('panelSnomed').value || '').trim();
            const tatRaw = String(document.getElementById('panelTatHours').value || '').trim();
            const tatUnit = document.getElementById('panelTatUnit').value === 'minutes' ? 'minutes' : 'hours';
            const tatValue = tatRaw === '' ? null : Number(String(tatRaw).replace(/,/g, ''));
            if (tatValue != null && (!Number.isFinite(tatValue) || tatValue <= 0 ||
                (tatUnit === 'minutes' ? tatValue > 43200 : tatValue > 720))) {
                showToast('Enter a TAT greater than 0 and no more than 720 hours (43200 minutes), or leave blank for the global default', 'error');
                document.getElementById('panelTatHours').focus(); return;
            }
            const tatHours = tatValue == null ? null : (tatUnit === 'minutes' ? tatValue / 60 : tatValue);

            const cleanTests = panelTests.map(function (t) {
                const mode = t.resultMode || (t.resultType === 'quantitative' ? 'numeric' : 'coded');
                const rec = {
                    name: t.name,
                    code: t.code,
                    unit: t.unit || '',
                    resultMode: mode,
                    resultType: mode === 'numeric' ? 'quantitative' : 'qualitative',
                    required: t.required !== false,
                    flaggingEnabled: t.flaggingEnabled !== false
                };
                if (mode === 'coded') {
                    const allowed = Array.isArray(t.allowedValues) && t.allowedValues.length
                        ? t.allowedValues
                        : (t.possibleValues || []).map(v => ({
                            value: v,
                            role: (Array.isArray(t.normalValues) && t.normalValues.includes(v))
                                 ? 'normal'
                                 : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
                          }));
                    rec.allowedValues = allowed.map(o => ({
                        value: o.value,
                        role: window.lcResultValues ? window.lcResultValues.normalizeRole(o.role) : o.role
                    }));
                    rec.possibleValues = rec.allowedValues.map(o => o.value);
                    rec.normalValues  = rec.allowedValues.filter(o => o.role === 'normal').map(o => o.value);
                } else if (mode === 'freeText') {
                    rec.normalValues = Array.isArray(t.normalValues) ? t.normalValues.slice() : [];
                } else if (mode === 'dual') {
                    rec.primaryMode = t.primaryMode === 'coded' ? 'coded' : 'numeric';
                    const nr = t.numericRange || {};
                    rec.numericRange = {
                        min: nr.min != null ? Number(nr.min) : null,
                        max: nr.max != null ? Number(nr.max) : null,
                        criticalLow: nr.criticalLow != null ? Number(nr.criticalLow) : null,
                        criticalHigh: nr.criticalHigh != null ? Number(nr.criticalHigh) : null
                    };
                    rec.codedOptions = (t.codedOptions || []).map(o => ({
                        value: o.value,
                        role: window.lcResultValues ? window.lcResultValues.normalizeRole(o.role) : o.role
                    }));
                }
                return rec;
            });

            cleanTests.forEach(ct => {
                const existing = tests.find(x => String(x.code).toUpperCase() === String(ct.code).toUpperCase());
                const record = {
                    id: existing?.id || 'test-' + ct.code,
                    name: ct.name,
                    code: ct.code,
                    unit: ct.unit,
                    resultMode: ct.resultMode,
                    resultType: ct.resultType,
                    allowedValues: ct.allowedValues || undefined,
                    possibleValues: ct.possibleValues || undefined,
                    normalValues: ct.normalValues || undefined,
                    primaryMode: ct.primaryMode || undefined,
                    numericRange: ct.numericRange || undefined,
                    codedOptions: ct.codedOptions || undefined,
                    flaggingEnabled: ct.flaggingEnabled,
                    department: ct.department || '',
                    status: 'active'
                };
                if (existing) Object.assign(existing, record);
                else tests.push(record);
            });
            try { localStorage.setItem('labcore_tests', JSON.stringify(tests)); } catch (e) {}

            const data = {
                name, code, categoryId, description, defaultComment, resultType,
                specimenType, container, tests: cleanTests, status: 'active',
                loincCode, snomedCode, tatHours, tatValue, tatUnit
            };

            const isEdit = document.getElementById('panelModalTitle').textContent.includes('Edit');
            let savedPanel = null;
            let editSnapshot = null;

            if (isEdit) {
                const editingId = document.getElementById('panelModal').dataset.editingId;
                let target = editingId ? panels.find(p => p.id === editingId) : null;
                if (!target) target = panels.find(p => p.name === name);
                if (target) {
                    editSnapshot = JSON.parse(JSON.stringify(target));
                    Object.assign(target, data); savedPanel = target;
                }
            }
            if (!savedPanel) {
                data.id = 'pan-' + Date.now();
                panels.push(data);
                savedPanel = data;
            }

            if (window.lcApiSavePanel && window.lcGetToken && window.lcGetToken()) {
                try {
                    const serverResult = await window.lcApiSavePanel(savedPanel);
                    // Server is the source of truth for the synced TAT target.
                    if (serverResult && 'tatHours' in serverResult) savedPanel.tatHours = serverResult.tatHours;
                } catch (e) {
                    if (!isEdit) panels = panels.filter(pn => pn.id !== savedPanel.id);
                    else if (editSnapshot) Object.assign(savedPanel, editSnapshot);
                    showToast('Panel was NOT saved: ' + e.message, 'error');
                    return;
                }
            } else {
                showToast('Panel was NOT saved: please sign in again.', 'error');
                return;
            }

            saveSharedPanelDatabase();
            if (window.lcUnsaved) window.lcUnsaved.clear('test-panel');
            closeModal('panelModal');
            renderPanels();
            populateRangeSelect();
            if (typeof window.lcSettings !== 'undefined') {
                window.lcSettings.setPanelTatSla(code, tatHours);
            }
            showToast(isEdit ? 'Panel updated successfully'
                : (panelPriceValue(savedPanel) > 0 ? 'Panel created successfully'
                   : 'Panel created — Needs pricing: set the Laboratory price in Price Management (admin, receptionist, Lab Scientist or Lab Manager)'));
        }

        async function deletePanel(id) {
            if (!confirm('Delete this panel? This will not delete reference ranges.')) return;
            try {
                if (!window.lcApiDeletePanel) throw new Error('Please sign in again.');
                await window.lcApiDeletePanel(id);
            } catch (e) {
                showToast('Panel was NOT deleted: ' + e.message, 'error');
                return;
            }
            panels = panels.filter(p => p.id !== id);
            saveSharedPanelDatabase();
            renderPanels();
            populateRangeSelect();
            showToast('Panel deleted');
        }

        /* =========================================================
           UNITS
        ========================================================= */

        function populateUnitSelect(selectedValue = '') {
            const select = document.getElementById('newTestUnit');
            if (!select) return;
            const previous = selectedValue || select.value || '';
            const sorted = [...units].sort((a, b) => a.symbol.localeCompare(b.symbol));
            select.innerHTML = '<option value="">No unit</option>' + sorted.map(u =>
                `<option value="${escapeHtml(u.symbol)}">${escapeHtml(u.symbol)} — ${escapeHtml(u.name)}</option>`
            ).join('');
            if ([...select.options].some(o => o.value === previous)) select.value = previous;
        }

        function openUnitManager() {
            renderUnitList();
            document.getElementById('unitSymbol').value = '';
            document.getElementById('unitName').value = '';
            document.getElementById('unitSymbol-error').textContent = '';
            document.getElementById('unitSymbol-error').className = 'lc-validation-message';
            document.getElementById('unitManagerModal').classList.add('active');
            setTimeout(() => document.getElementById('unitSymbol').focus(), 100);
        }

        function createUnit() {
            const symbol = document.getElementById('unitSymbol').value.trim();
            const name = document.getElementById('unitName').value.trim();
            const category = document.getElementById('unitCategory').value;
            if (!symbol) { showToast('Unit symbol is required', 'error'); document.getElementById('unitSymbol').focus(); return; }
            if (!name) { showToast('Unit name is required', 'error'); document.getElementById('unitName').focus(); return; }
            if (units.some(u => u.symbol.toLowerCase() === symbol.toLowerCase())) { showToast('This unit already exists', 'error'); document.getElementById('unitSymbol').focus(); return; }
            units.push({ id: 'unit-' + Date.now(), symbol, name, category });
            saveUnits();
            document.getElementById('unitSymbol').value = '';
            document.getElementById('unitName').value = '';
            document.getElementById('unitSymbol-error').textContent = '';
            document.getElementById('unitSymbol-error').className = 'lc-validation-message';
            populateUnitSelect(symbol);
            populateEditUnitSelect(symbol);
            renderUnitList();
            showToast(`${symbol} created successfully`);
            setTimeout(() => document.getElementById('unitSymbol').focus(), 100);
        }

        function deleteUnit(id) {
            const unit = units.find(u => u.id === id);
            if (!unit) return;
            if (units.length <= 1) { showToast('At least one unit must remain', 'error'); return; }
            const usedBy = panels.reduce((count, panel) => count + (panel.tests || []).filter(test => test.unit === unit.symbol).length, 0);
            if (usedBy > 0) { showToast(`Cannot delete ${unit.symbol}: it is used by ${usedBy} test(s).`, 'error'); return; }
            if (!confirm(`Delete unit "${unit.symbol}"?`)) return;
            units = units.filter(u => u.id !== id);
            saveUnits();
            populateUnitSelect();
            populateEditUnitSelect();
            renderUnitList();
            showToast(`${unit.symbol} deleted`);
        }

        function renderUnitList() {
            const list = document.getElementById('unitList');
            if (!list) return;
            const sorted = [...units].sort((a, b) => a.category.localeCompare(b.category) || a.symbol.localeCompare(b.symbol));
            list.innerHTML = `
                <div class="unit-row">
                    <span>Symbol</span><span>Name</span><span>Category</span><span></span>
                </div>
                ${sorted.map(u => `
                    <div class="unit-row">
                        <strong>${escapeHtml(u.symbol)}</strong>
                        <span>${escapeHtml(u.name)}</span>
                        <span style="color:#5F5B75;">${escapeHtml(u.category)}</span>
                        <button class="btn btn-danger btn-sm" onclick="deleteUnit('${u.id}')">🗑️</button>
                    </div>
                `).join('')}
            `;
        }

        /* =========================================================
           REFERENCE RANGES
        ========================================================= */

        function getTestConfigByName(name) {
            const n = String(name || '').toLowerCase().trim();
            for (const panel of panels) {
                const t = (panel.tests || []).find(x => (x.name || '').toLowerCase() === n || (x.code || '').toLowerCase() === n);
                if (t) return t;
            }
            const standalone = (() => { try { return JSON.parse(localStorage.getItem('labcore_tests') || '[]'); } catch (e) { return []; } })();
            return standalone.find(x => (x.name || '').toLowerCase() === n || (x.code || '').toLowerCase() === n) || null;
        }

        function getReferenceRangeMode(test, range) {
            const cfg = getTestConfigByName(test.name) || {};
            const declaredMode = test.resultMode || cfg.resultMode;
            if (declaredMode === 'numeric' || (!declaredMode &&
                (test.resultType === 'quantitative' || test.resultType === 'numeric'))) return 'numeric';
            // v8.9.41: an analyte with a numeric reference range is
            // numeric even inside a qualitative panel (Parasite
            // Density in Malaria Panel) — panel type must not force
            // coded urine-style values onto it.
            if (!declaredMode && range && (range.type === 'quantitative' ||
                range.min != null || range.max != null ||
                (range.numericRange && (range.numericRange.min != null ||
                 range.numericRange.max != null)))) return 'numeric';
            if (declaredMode === 'dual' || (range && range.type === 'dual')) return 'dual';
            if (declaredMode === 'coded' || declaredMode === 'freeText' ||
                test.resultType === 'qualitative' || test.resultType === 'categorical') {
                return declaredMode === 'freeText' ? 'freeText' : 'coded';
            }
            if (range && (range.type === 'qualitative' || range.type === 'categorical' ||
                Array.isArray(range.possibleValues) || Array.isArray(range.allowedValues))) return 'coded';
            return 'numeric';
        }

        function getNumericRangeValues(range, cfg) {
            range = range || {};
            cfg = cfg || {};
            const numeric = range.numericRange || cfg.numericRange || {};
            let min = numeric.min != null ? numeric.min : range.min;
            let max = numeric.max != null ? numeric.max : range.max;
            const possible = Array.isArray(range.possibleValues) ? range.possibleValues
                : Array.isArray(range.allowedValues) ? range.allowedValues.map(option => option.value)
                : [];
            if (min == null && max == null && possible.length === 1) {
                const match = String(possible[0]).match(/^\s*(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?:\s*\/?[a-zA-Zµ^0-9]+)?\s*$/);
                if (match) { min = Number(match[1]); max = Number(match[2]); }
            }
            if (min == null && max == null && possible.length > 1 &&
                possible.every(value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(String(value).trim()))) {
                const values = possible.map(Number);
                min = Math.min.apply(null, values);
                max = Math.max.apply(null, values);
            }
            return {
                min: min != null ? min : '',
                max: max != null ? max : '',
                criticalLow: numeric.criticalLow != null ? numeric.criticalLow : range.criticalLow,
                criticalHigh: numeric.criticalHigh != null ? numeric.criticalHigh : range.criticalHigh
            };
        }

        function getUniquePanelTests(panel) {
            const tests = [];
            const indexes = new Map();
            (panel.tests || []).forEach(test => {
                const key = String(test.name || test.code || '').trim().toLowerCase();
                if (!key) return;
                if (!indexes.has(key)) {
                    indexes.set(key, tests.length);
                    tests.push(test);
                    return;
                }
                const index = indexes.get(key);
                const existing = tests[index];
                const existingMode = existing.resultMode || '';
                const nextMode = test.resultMode || '';
                if (existingMode !== 'numeric' && nextMode === 'numeric') tests[index] = test;
            });
            return tests;
        }

        function ageGroupOptionsForPanel(panelId) {
            const defaults = ['all', '0-12 months', '1-18 years', '19-50 years', '51+ years'];
            const blob = referenceRanges[panelId] || {};
            const keys = Object.keys(blob).filter(k => k !== '_meta');
            const merged = [];
            defaults.concat(keys).forEach(k => { if (!merged.includes(k)) merged.push(k); });
            return merged;
        }
        function ageGroupDisplay(panelId, key) {
            if (key === 'all') return 'All Ages';
            const node = (referenceRanges[panelId] || {})[key];
            const meta = window.lcResultValues
                ? window.lcResultValues.ageGroupMeta(key, node) : null;
            if (meta && meta.structured) {
                const label = window.lcResultValues.ageGroupLabel(meta);
                return meta.name && meta.name !== label ? meta.name + ' (' + label + ')' : label;
            }
            return key + ' (no ages set — will not auto-match)';
        }
        function populateAgeGroupSelect(panelId) {
            const sel = document.getElementById('rangeAgeGroup');
            if (!sel) return;
            const current = sel.value || 'all';
            sel.innerHTML = ageGroupOptionsForPanel(panelId).map(k =>
                '<option value="' + escapeHtml(k) + '">' +
                escapeHtml(ageGroupDisplay(panelId, k)) + '</option>').join('');
            sel.value = [...sel.options].some(o => o.value === current) ? current : 'all';
        }
        // v8.9.21 (Jacob): Reference Ranges panel picker is a searchable
        // autocomplete. The hidden #rangePanelSelect stays the single source
        // of truth every existing range function already reads.
        let rangePanelFiltered = [];
        let rangePanelActive = -1;
        function rangePanelDept(panel) {
            if (!panel) return '';
            if (panel.department || panel.categoryName) return panel.department || panel.categoryName;
            const cat = categories.find(c => c.id === panel.categoryId);
            return cat ? cat.name : '';
        }
        function rangePanelLabel(panel) {
            if (!panel) return '';
            const name = String(panel.name || '');
            if (!panel.code || name.toLowerCase().endsWith('(' + String(panel.code).toLowerCase() + ')')) return name;
            return name + ' (' + panel.code + ')';
        }
        function rangePanelSearchText(panel) {
            const analytes = (panel.tests || []).map(t => (t.name || '') + ' ' + (t.code || '')).join(' ');
            return [panel.name, panel.code, rangePanelDept(panel), analytes]
                .join(' ').toLowerCase();
        }
        function rangePanelMatches(query) {
            const q = String(query || '').trim().toLowerCase();
            const active = panels.filter(p => p.status === 'active');
            if (!q) return active;
            const terms = q.split(/\s+/);
            return active.filter(p => {
                const hay = rangePanelSearchText(p);
                return terms.every(t => hay.includes(t));
            });
        }
        function syncRangePanelInput() {
            const input = document.getElementById('rangePanelSearch');
            const sel = document.getElementById('rangePanelSelect');
            const clear = document.getElementById('rangePanelClear');
            if (!input || !sel) return;
            const panel = panels.find(p => p.id === sel.value);
            input.value = panel ? rangePanelLabel(panel) : '';
            if (clear) clear.hidden = !sel.value;
        }
        function closeRangePanelList(restore) {
            const input = document.getElementById('rangePanelSearch');
            const list = document.getElementById('rangePanelListbox');
            if (list) list.hidden = true;
            if (input) { input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
            rangePanelActive = -1;
            if (restore) syncRangePanelInput();
        }
        function renderRangePanelList(query) {
            const input = document.getElementById('rangePanelSearch');
            const list = document.getElementById('rangePanelListbox');
            const sel = document.getElementById('rangePanelSelect');
            if (!input || !list) return;
            list.dataset.query = query || '';
            rangePanelFiltered = rangePanelMatches(query);
            if (rangePanelActive >= rangePanelFiltered.length) rangePanelActive = rangePanelFiltered.length - 1;
            if (!rangePanelFiltered.length) {
                list.innerHTML = '<div class="panel-autocomplete-empty" role="option" aria-disabled="true">No panels match &ldquo;' +
                    escapeHtml(String(query || '').trim()) + '&rdquo;. Try a name, code, department or analyte.</div>';
            } else {
                list.innerHTML = rangePanelFiltered.map((panel, i) => {
                    const dept = rangePanelDept(panel);
                    const count = (panel.tests || []).length;
                    const meta = [panel.code, dept, count ? count + (count === 1 ? ' analyte' : ' analytes') : '']
                        .filter(Boolean).join(' · ');
                    return '<button type="button" class="panel-autocomplete-option' +
                        (i === rangePanelActive ? ' active' : '') + '" role="option" id="rangePanelOption-' + i +
                        '" aria-selected="' + (sel && sel.value === panel.id ? 'true' : 'false') +
                        '" data-panel-id="' + escapeHtml(panel.id) + '">' +
                        escapeHtml(panel.name) +
                        (meta ? '<span class="pa-meta">' + escapeHtml(meta) + '</span>' : '') + '</button>';
                }).join('');
            }
            list.hidden = false;
            input.setAttribute('aria-expanded', 'true');
            if (rangePanelActive >= 0) {
                input.setAttribute('aria-activedescendant', 'rangePanelOption-' + rangePanelActive);
                const el = document.getElementById('rangePanelOption-' + rangePanelActive);
                if (el) el.scrollIntoView({ block: 'nearest' });
            } else {
                input.removeAttribute('aria-activedescendant');
            }
        }
        function chooseRangePanel(panelId) {
            const sel = document.getElementById('rangePanelSelect');
            if (!sel) return;
            if (sel.value !== panelId && window.lcUnsaved &&
                !window.lcUnsaved.confirmDiscard('reference-ranges')) {
                closeRangePanelList(true);
                return;
            }
            sel.value = panelId;
            closeRangePanelList(false);
            syncRangePanelInput();
            renderRanges();
        }
        function initRangePanelAutocomplete() {
            const input = document.getElementById('rangePanelSearch');
            const list = document.getElementById('rangePanelListbox');
            const clear = document.getElementById('rangePanelClear');
            const toggle = document.getElementById('rangePanelToggle');
            if (!input || !list || input.dataset.autocompleteReady) return;
            input.dataset.autocompleteReady = '1';
            input.addEventListener('focus', () => {
                input.select();
                rangePanelActive = -1;
                renderRangePanelList('');
            });
            input.addEventListener('click', () => {
                if (list.hidden) { rangePanelActive = -1; renderRangePanelList(''); }
            });
            input.addEventListener('input', () => {
                rangePanelActive = rangePanelMatches(input.value).length ? 0 : -1;
                renderRangePanelList(input.value);
            });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (list.hidden) renderRangePanelList(input.value === rangePanelLabel(panels.find(p => p.id === document.getElementById('rangePanelSelect').value)) ? '' : input.value);
                    const n = rangePanelFiltered.length;
                    if (!n) return;
                    rangePanelActive = e.key === 'ArrowDown'
                        ? (rangePanelActive + 1) % n
                        : (rangePanelActive - 1 + n) % n;
                    renderRangePanelList(list.dataset.query !== undefined ? list.dataset.query : input.value);
                } else if (e.key === 'Enter') {
                    if (!list.hidden && rangePanelActive >= 0 && rangePanelFiltered[rangePanelActive]) {
                        e.preventDefault();
                        chooseRangePanel(rangePanelFiltered[rangePanelActive].id);
                    }
                } else if (e.key === 'Escape') {
                    if (!list.hidden) { e.preventDefault(); e.stopPropagation(); closeRangePanelList(true); }
                } else if (e.key === 'Tab') {
                    closeRangePanelList(true);
                }
            });
            list.addEventListener('mousedown', (e) => {
                const btn = e.target.closest('[data-panel-id]');
                if (!btn) return;
                e.preventDefault();
                chooseRangePanel(btn.dataset.panelId);
            });
            list.addEventListener('mousemove', (e) => {
                const btn = e.target.closest('[data-panel-id]');
                if (!btn) return;
                const idx = rangePanelFiltered.findIndex(p => p.id === btn.dataset.panelId);
                if (idx >= 0 && idx !== rangePanelActive) {
                    rangePanelActive = idx;
                    list.querySelectorAll('.panel-autocomplete-option').forEach((el, i) =>
                        el.classList.toggle('active', i === idx));
                    input.setAttribute('aria-activedescendant', 'rangePanelOption-' + idx);
                }
            });
            if (clear) clear.addEventListener('click', () => {
                chooseRangePanel('');
                input.focus();
            });
            if (toggle) toggle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                if (list.hidden) { input.focus(); rangePanelActive = -1; list.dataset.query = ''; renderRangePanelList(''); }
                else closeRangePanelList(true);
            });
            document.addEventListener('mousedown', (e) => {
                const wrap = document.getElementById('rangePanelAutocomplete');
                if (wrap && !wrap.contains(e.target)) closeRangePanelList(true);
            });
        }
        function populateRangeSelect() {
            const sel = document.getElementById('rangePanelSelect');
            const currentVal = sel.value;
            sel.innerHTML = '<option value="">Select a panel...</option>' +
                panels.filter(p => p.status === 'active').map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.code)})</option>`).join('');
            if (currentVal && [...sel.options].some(o => o.value === currentVal)) sel.value = currentVal;
            initRangePanelAutocomplete();
            syncRangePanelInput();
            populateAgeGroupSelect(sel.value);
            if (sel.value) renderRanges();
        }

        // Per-analyte lookup with fallback, mirroring result entry:
        // chosen age/sex -> chosen age/all sexes -> all ages/sex -> all/all.
        function lookupRangeForDisplay(panelId, testName, ageGroup, sex) {
            const blob = referenceRanges[panelId] || {};
            const candidates = [];
            const push = (a, s) => { if (!candidates.some(c => c[0] === a && c[1] === s)) candidates.push([a, s]); };
            push(ageGroup, sex); push(ageGroup, 'all'); push('all', sex); push('all', 'all');
            for (const [a, s] of candidates) {
                const node = blob[a] && blob[a][s];
                if (node && node[testName]) {
                    return { range: node[testName], ageKey: a, sexKey: s,
                        inherited: !(a === ageGroup && s === sex) };
                }
            }
            return null;
        }
        function codedOptionsOf(range, cfg) {
            const allowed = (range && range.allowedValues) || (cfg && cfg.allowedValues);
            if (Array.isArray(allowed) && allowed.length) {
                return allowed.map(o => ({ value: o.value,
                    role: window.lcResultValues ? window.lcResultValues.normalizeRole(o.role) : o.role }));
            }
            const possible = (range && range.possibleValues) || (cfg && cfg.possibleValues) || [];
            const normals = (range && range.normalValues) || (cfg && cfg.normalValues) || [];
            return possible.map(v => ({ value: v,
                role: normals.some(n => String(n).toLowerCase() === String(v).toLowerCase())
                    ? 'normal'
                    : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal' }));
        }
        function renderRanges() {
            const panelId = document.getElementById('rangePanelSelect').value;
            const container = document.getElementById('rangesContainer');
            if (!panelId) {
                container.innerHTML = `<div class="empty-state"><h3>Select a Panel</h3><p>Choose a panel above to view and edit reference ranges</p></div>`;
                return;
            }
            const panel = panels.find(p => p.id === panelId);
            if (!panel) { container.innerHTML = `<div class="empty-state"><h3>Panel not found</h3></div>`; return; }
            populateAgeGroupSelect(panelId);
            const ageGroup = document.getElementById('rangeAgeGroup').value;
            const sex = document.getElementById('rangeSex').value;

            let html = `
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;flex-wrap:wrap;gap:10px;">
                    <div>
                        <h3 style="font-size:14px;">${escapeHtml(panel.name)}</h3>
                        <p style="font-size:12px;color:var(--lc-muted);">
                            Editing group: <strong>${escapeHtml(ageGroupDisplay(panelId, ageGroup))}</strong> | Sex: ${sex === 'all' ? 'All Sexes' : sex}
                        </p>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button class="btn btn-primary btn-sm" onclick="openRangeEditor('${panelId}','${escapeHtml(ageGroup)}','${sex}')">Edit Ranges</button>
                        <button class="btn btn-danger btn-sm" onclick="deleteAgeGroup('${panelId}','${escapeHtml(ageGroup)}','${sex}')">Delete Group</button>
                    </div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:14px;padding:12px;border:1px solid var(--lc-border);border-radius:10px;">
                    <div class="range-field" style="flex:1 1 130px;"><label>Test with patient age</label>
                        <input type="text" inputmode="decimal" id="agePreviewValue" placeholder="e.g. 5"></div>
                    <div class="range-field" style="flex:0 1 120px;"><label>Unit</label>
                        <select id="agePreviewUnit"><option value="years">years</option><option value="months">months</option><option value="days">days</option></select></div>
                    <div class="range-field" style="flex:0 1 130px;"><label>Sex</label>
                        <select id="agePreviewSex"><option value="all">All Sexes</option><option value="Male">Male</option><option value="Female">Female</option></select></div>
                    <button class="btn btn-sm" onclick="previewAgeGroupMatch()">Which group applies?</button>
                    <div id="agePreviewResult" style="flex:1 1 220px;font-size:12px;color:var(--lc-muted);"></div>
                </div>
                <table class="ranges-table">
                    <thead><tr><th>Test</th><th>Reference Range / Values</th><th>Critical Low</th><th>Critical High</th><th>Source</th></tr></thead>
                    <tbody>
            `;
            const panelTests = getUniquePanelTests(panel);
            panelTests.forEach(test => {
                const cfg = getTestConfigByName(test.name) || test;
                const found = lookupRangeForDisplay(panelId, test.name, ageGroup, sex);
                let range = found ? found.range : null;
                const mode = getReferenceRangeMode(test, range);
                if (!range && cfg && (mode === 'dual' || mode === 'coded' || mode === 'freeText')) {
                    range = { type: mode === 'dual' ? 'dual' : mode === 'freeText' ? 'freeText' : 'qualitative',
                        resultMode: mode, numericRange: cfg.numericRange || {},
                        codedOptions: cfg.codedOptions || [],
                        allowedValues: cfg.allowedValues || null,
                        possibleValues: cfg.possibleValues || null,
                        normalValues: cfg.normalValues || [] };
                }
                if (!range) {
                    html += `<tr><td><strong>${escapeHtml(test.name)}</strong></td><td colspan="4" style="color:#858985;">No range defined — add using Edit Ranges</td></tr>`;
                    return;
                }
                let rangeDisplay = '';
                let cLow = '—', cHigh = '—';
                if (mode === 'dual') {
                    const nr = range.numericRange || cfg.numericRange || {};
                    const coded = (range.codedOptions && range.codedOptions.length)
                        ? range.codedOptions : (cfg.codedOptions || []);
                    const numText = (nr.min != null || nr.max != null)
                        ? (nr.min != null && nr.max != null ? nr.min + ' – ' + nr.max
                            : (nr.min != null ? '≥ ' + nr.min : '≤ ' + nr.max))
                          + (test.unit ? ' ' + escapeHtml(test.unit) : '') : '';
                    const normals = coded.filter(o => o.role === 'normal').map(o => escapeHtml(o.value)).join(' / ');
                    rangeDisplay = [numText, normals ? 'or ' + normals : ''].filter(Boolean).join(' · ') || '—';
                    if (nr.criticalLow != null) cLow = '< ' + nr.criticalLow + ' ' + escapeHtml(test.unit || '');
                    if (nr.criticalHigh != null) cHigh = '> ' + nr.criticalHigh + ' ' + escapeHtml(test.unit || '');
                } else if (mode === 'coded') {
                    const opts = codedOptionsOf(range, cfg);
                    rangeDisplay = opts.map(o => {
                        const style = o.role === 'normal'
                            ? 'background:#e6f0e8;color:#2B7A4B;font-weight:700;'
                            : o.role === 'abnormal'
                                ? 'background:#FBE9E7;color:#842029;'
                                : 'background:#eef0f2;color:#5F5B75;';
                        const mark = o.role === 'normal' ? ' ✓' : o.role === 'neutral' ? ' (no flag)' : '';
                        return `<span style="display:inline-block;padding:2px 8px;margin:2px;border-radius:10px;font-size:10px;${style}">${escapeHtml(o.value)}${mark}</span>`;
                    }).join('') || '—';
                    if (range.interpretation) {
                        rangeDisplay += '<div style="font-size:11px;color:var(--lc-muted);margin-top:4px;">' +
                            escapeHtml(range.interpretation) + '</div>';
                    }
                } else if (mode === 'freeText') {
                    const normals = range.normalValues || cfg.normalValues || [];
                    rangeDisplay = range.interpretation ? escapeHtml(range.interpretation)
                        : normals.length ? 'Normal: ' + normals.map(escapeHtml).join(', ')
                        : '— (no auto flag)';
                } else {
                    const numeric = getNumericRangeValues(range, cfg);
                    rangeDisplay = `${numeric.min === '' || numeric.min == null ? '—' : numeric.min} – ${numeric.max === '' || numeric.max == null ? '—' : numeric.max}${test.unit ? ' ' + escapeHtml(test.unit) : ''}`;
                    if (numeric.criticalLow != null) cLow = '< ' + numeric.criticalLow + ' ' + escapeHtml(test.unit || '');
                    if (numeric.criticalHigh != null) cHigh = '> ' + numeric.criticalHigh + ' ' + escapeHtml(test.unit || '');
                }
                const source = found
                    ? (found.inherited
                        ? 'Inherited from ' + escapeHtml(ageGroupDisplay(panelId, found.ageKey)) +
                          (found.sexKey !== 'all' ? ' · ' + found.sexKey : '')
                        : 'This group')
                    : 'Parameter settings';
                html += `<tr>
                    <td><strong>${escapeHtml(test.name)}</strong> <span style="color:#8a8e8a;font-size:10px;">${escapeHtml(test.code || '')}</span></td>
                    <td>${rangeDisplay}</td>
                    <td style="color:#B3261E;">${cLow}</td>
                    <td style="color:#B3261E;">${cHigh}</td>
                    <td style="font-size:11px;color:var(--lc-muted);">${source}</td>
                </tr>`;
            });
            if (!panelTests.length) {
                html += `<tr><td colspan="5" style="text-align:center;color:#858985;padding:30px;">No tests in this panel.</td></tr>`;
            }
            html += `</tbody></table>`;
            container.innerHTML = html;
        }

        function previewAgeGroupMatch() {
            const panelId = document.getElementById('rangePanelSelect').value;
            const out = document.getElementById('agePreviewResult');
            const value = Number(document.getElementById('agePreviewValue').value);
            const unit = document.getElementById('agePreviewUnit').value;
            const sex = document.getElementById('agePreviewSex').value;
            if (!panelId || !Number.isFinite(value) || value < 0) {
                out.textContent = 'Enter an age to preview.';
                return;
            }
            const days = value * (window.lcResultValues.UNIT_DAYS[unit] || 365.25);
            const blob = referenceRanges[panelId] || {};
            const candidates = window.lcResultValues.ageGroupCandidates(blob, days);
            const specific = candidates.filter(k => k !== 'all');
            out.innerHTML = specific.length
                ? 'Uses <strong>' + escapeHtml(ageGroupDisplay(panelId, specific[0])) + '</strong>' +
                  (sex !== 'all' ? ' · ' + sex + ' ranges where set, otherwise All Sexes' : '') +
                  '; anything not set there falls back to All Ages.'
                : 'No age-specific group matches — uses <strong>All Ages</strong>' +
                  (sex !== 'all' ? ' · ' + sex + ' where set' : '') + '.';
        }

        function codedRowHtml(value, role, cls) {
            const r = window.lcResultValues ? window.lcResultValues.normalizeRole(role) : role;
            return '<div class="coded-value-row">' +
                '<input type="text" class="' + cls + '-value" value="' + escapeHtml(value || '') +
                '" placeholder="e.g. Positive" oninput="markRangeChanged(this)">' +
                '<select class="' + cls + '-role" onchange="markRangeChanged(this)">' +
                '<option value="normal"' + (r === 'normal' ? ' selected' : '') + '>Normal</option>' +
                '<option value="abnormal"' + (r === 'abnormal' ? ' selected' : '') + '>Abnormal</option>' +
                '<option value="neutral"' + (r === 'neutral' ? ' selected' : '') + '>No flag (neutral)</option>' +
                '</select>' +
                '<button type="button" class="btn btn-sm btn-danger" title="Remove value" ' +
                'onclick="this.closest(\'.coded-value-row\').remove()">✕</button></div>';
        }
        function addRangeCodedRow(btn) {
            const wrap = btn.closest('.range-card').querySelector('.range-coded-list');
            const div = document.createElement('div');
            div.innerHTML = codedRowHtml('', 'neutral', 'range-coded');
            wrap.appendChild(div.firstChild);
            const input = wrap.lastChild.querySelector('input');
            if (input) input.focus();
        }
        function numericFieldsHtml(values, unit) {
            const v = x => x == null || x === '' ? '' : escapeHtml(String(x));
            return '<div class="range-grid">' +
                '<div class="range-field"><label>Minimum</label>' +
                '<input type="text" inputmode="decimal" autocomplete="off" class="range-min" value="' + v(values.min) +
                '" placeholder="e.g. 0" oninput="markRangeChanged(this)"></div>' +
                '<div class="range-field"><label>Maximum</label>' +
                '<input type="text" inputmode="decimal" autocomplete="off" class="range-max" value="' + v(values.max) +
                '" placeholder="e.g. 30,000" oninput="markRangeChanged(this)"></div>' +
                '<div class="range-field"><label>Unit</label>' +
                '<input type="text" class="range-unit" value="' + escapeHtml(unit || '') +
                '" placeholder="e.g. /HPF" readonly title="Unit comes from the parameter settings"></div>' +
                '</div>' +
                '<details class="range-optional"' +
                ((values.criticalLow != null && values.criticalLow !== '') ||
                 (values.criticalHigh != null && values.criticalHigh !== '') ? ' open' : '') + '>' +
                '<summary>Critical limits (optional)</summary>' +
                '<div class="range-grid" style="margin-top:10px;">' +
                '<div class="range-field"><label>Critical low — flag LL below</label>' +
                '<input type="text" inputmode="decimal" autocomplete="off" class="range-critical-low" value="' + v(values.criticalLow) +
                '" placeholder="Optional" oninput="markRangeChanged(this)"></div>' +
                '<div class="range-field"><label>Critical high — flag HH above</label>' +
                '<input type="text" inputmode="decimal" autocomplete="off" class="range-critical-high" value="' + v(values.criticalHigh) +
                '" placeholder="Optional" oninput="markRangeChanged(this)"></div>' +
                '</div></details>';
        }

        function openRangeEditor(panelId, ageGroup, sex) {
            editingPanelId = panelId;
            editingAgeGroup = ageGroup;
            editingSex = sex;
            editedRanges = {};
            const panel = panels.find(p => p.id === panelId);
            if (!panel) { showToast('Panel not found', 'error'); return; }
            document.getElementById('rangeEditorSubtitle').textContent =
                'Editing: ' + panel.name + ' | Age: ' + ageGroupDisplay(panelId, ageGroup) +
                ' | Sex: ' + (sex === 'all' ? 'All Sexes' : sex);

            let content = '<p style="font-size:12px;color:var(--lc-muted);margin-bottom:14px;">' +
                'Set <strong>your own</strong> <strong>Minimum</strong> and <strong>Maximum</strong> for each numeric test — ' +
                'there is no hidden cap (type 30,000, >=30,000 or any larger value; commas and >, <, >=, <= are understood). ' +
                'Critical limits are optional. Coded values can all be <strong>No flag (neutral)</strong> ' +
                '— for example pregnancy Positive and Negative.</p><div class="range-cards">';

            getUniquePanelTests(panel).forEach(test => {
                const cfg = getTestConfigByName(test.name) || test;
                const found = lookupRangeForDisplay(panelId, test.name, ageGroup, sex);
                const range = found ? found.range : {};
                const mode = getReferenceRangeMode(test, range);
                const flaggingOff = range.flaggingEnabled === false || cfg.flaggingEnabled === false;
                content += '<div class="range-card" data-test="' + escapeHtml(test.name) +
                    '" data-type="' + mode + '">' +
                    '<div class="range-card-head"><strong>' + escapeHtml(test.name) + '</strong>' +
                    '<span class="range-mode-badge">' + mode + '</span></div>';
                if (found && found.inherited) {
                    content += '<p style="font-size:11px;color:var(--lc-muted);margin:-4px 0 10px;">' +
                        'Currently inherited from ' + escapeHtml(ageGroupDisplay(panelId, found.ageKey)) +
                        '. Saving here creates a range for this group.</p>';
                }
                if (mode === 'numeric') {
                    content += numericFieldsHtml(getNumericRangeValues(range, cfg), test.unit);
                } else if (mode === 'dual') {
                    const nr = range.numericRange || cfg.numericRange || {};
                    content += '<p style="font-size:11px;font-weight:700;color:var(--lc-muted);">Numeric branch</p>' +
                        numericFieldsHtml(nr, test.unit) +
                        '<p style="font-size:11px;font-weight:700;color:var(--lc-muted);margin:14px 0 8px;">Coded branch — value and flag role</p>' +
                        '<div class="range-coded-list">' +
                        ((range.codedOptions && range.codedOptions.length)
                            ? range.codedOptions : (cfg.codedOptions || []))
                            .map(o => codedRowHtml(o.value, o.role, 'range-coded')).join('') +
                        '</div><button type="button" class="btn btn-sm" onclick="addRangeCodedRow(this)">+ Add coded value</button>';
                } else if (mode === 'coded') {
                    const opts = codedOptionsOf(range, cfg);
                    content += '<p style="font-size:11px;color:var(--lc-muted);margin-bottom:8px;">' +
                        'Each value: Normal, Abnormal, or No flag (neutral). No value has to be Normal.</p>' +
                        '<div class="range-coded-list">' +
                        (opts.length ? opts : [{ value: '', role: 'neutral' }])
                            .map(o => codedRowHtml(o.value, o.role, 'range-coded')).join('') +
                        '</div><button type="button" class="btn btn-sm" onclick="addRangeCodedRow(this)">+ Add value</button>';
                } else { // freeText
                    const normals = range.normalValues || cfg.normalValues || [];
                    content += '<div class="range-grid">' +
                        '<div class="range-field"><label>Expected normal values (optional, comma-separated)</label>' +
                        '<input type="text" class="range-normal-values" value="' +
                        escapeHtml(normals.join(', ')) +
                        '" placeholder="Leave blank for no auto flag" oninput="markRangeChanged(this)"></div></div>';
                }
                if (mode === 'coded' || mode === 'freeText' || mode === 'dual') {
                    content += '<div class="range-field" style="margin-top:12px;">' +
                        '<label>Reference / interpretation shown on report (optional)</label>' +
                        '<input type="text" class="range-interpretation" value="' +
                        escapeHtml(range.interpretation || '') +
                        '" placeholder="e.g. Positive or Negative" oninput="markRangeChanged(this)"></div>';
                }
                content += '<label class="range-flag-row">' +
                    '<input type="checkbox" class="range-flagging" ' + (flaggingOff ? '' : 'checked') +
                    ' onchange="markRangeChanged(this)"> Flag results outside this range</label>';
                content += '</div>';
            });
            content += '</div>';
            document.getElementById('rangeEditorContent').innerHTML = content;
            document.getElementById('rangeEditorModal').classList.add('active');
        }

        function markRangeChanged(input) {
            const card = input.closest('.range-card');
            if (card) card.classList.add('changed');
        }

        async function saveRangeEdits() {
            if (!editingPanelId) { showToast('No panel selected', 'error'); return; }
            const panel = panels.find(p => p.id === editingPanelId);
            if (!panel) { showToast('Panel not found', 'error'); return; }
            const cards = Array.from(document.querySelectorAll('#rangeEditorContent .range-card'));
            const parsed = [];
            for (const card of cards) {
                const testName = card.dataset.test;
                const mode = card.dataset.type;
                const flaggingEnabled = card.querySelector('.range-flagging').checked;
                const interpretationEl = card.querySelector('.range-interpretation');
                const interpretation = interpretationEl ? interpretationEl.value.trim() : '';
                const num = cls => {
                    const el = card.querySelector(cls);
                    if (!el || el.value.trim() === '') return null;
                    const n = Number(el.value.trim().replace(/^(>=|<=|>|<|=|≥|≤)\s*/, '').replace(/,/g, '')); // >=30,000 etc allowed
                    return Number.isFinite(n) ? n : NaN;
                };
                if (mode === 'numeric' || mode === 'dual') {
                    const min = num('.range-min'), max = num('.range-max');
                    const cLow = num('.range-critical-low'), cHigh = num('.range-critical-high');
                    const bad = [['Minimum', min], ['Maximum', max],
                        ['Critical low', cLow], ['Critical high', cHigh]]
                        .find(([, v]) => Number.isNaN(v));
                    if (bad) {
                        showToast(bad[0] + ' for ' + testName + ' must be a number', 'error');
                        return;
                    }
                    if (min != null && max != null && min > max) {
                        showToast('Minimum is greater than maximum for ' + testName +
                            ' — check the two boxes', 'error');
                        card.querySelector('.range-min').focus();
                        return;
                    }
                    if (cLow != null && min != null && cLow > min) {
                        showToast('Critical low for ' + testName +
                            ' should be at or below the minimum', 'error');
                        return;
                    }
                    if (cHigh != null && max != null && cHigh < max) {
                        showToast('Critical high for ' + testName +
                            ' should be at or above the maximum', 'error');
                        return;
                    }
                    parsed.push({ testName, mode, min, max, cLow, cHigh, flaggingEnabled, interpretation });
                }
                if (mode === 'coded' || mode === 'dual') {
                    const options = Array.from(card.querySelectorAll('.coded-value-row'))
                        .map(row => ({
                            value: row.querySelector('.range-coded-value').value.trim(),
                            role: row.querySelector('.range-coded-role').value
                        })).filter(o => o.value);
                    // No normal value required: all-neutral is valid.
                    const entry = parsed.find(x => x.testName === testName);
                    if (entry) entry.options = options;
                    else parsed.push({ testName, mode, options, flaggingEnabled, interpretation });
                }
                if (mode === 'freeText') {
                    const normals = card.querySelector('.range-normal-values').value
                        .split(',').map(v => v.trim()).filter(Boolean);
                    parsed.push({ testName, mode, normals, flaggingEnabled, interpretation });
                }
            }

            if (!referenceRanges[editingPanelId]) referenceRanges[editingPanelId] = {};
            if (!referenceRanges[editingPanelId][editingAgeGroup]) {
                referenceRanges[editingPanelId][editingAgeGroup] = {};
            }
            if (!referenceRanges[editingPanelId][editingAgeGroup][editingSex]) {
                referenceRanges[editingPanelId][editingAgeGroup][editingSex] = {};
            }
            const dest = referenceRanges[editingPanelId][editingAgeGroup][editingSex];
            let updated = 0;
            parsed.forEach(entry => {
                let range = null;
                if (entry.mode === 'numeric') {
                    if (entry.min == null && entry.max == null &&
                        entry.cLow == null && entry.cHigh == null && !dest[entry.testName]) return;
                    range = { type: 'quantitative', resultMode: 'numeric',
                        min: entry.min, max: entry.max,
                        criticalLow: entry.cLow, criticalHigh: entry.cHigh };
                } else if (entry.mode === 'dual') {
                    const existing = dest[entry.testName] || {};
                    const cfg = getTestConfigByName(entry.testName) || {};
                    range = { type: 'dual', resultMode: 'dual',
                        primaryMode: existing.primaryMode || cfg.primaryMode || 'numeric',
                        numericRange: { min: entry.min, max: entry.max,
                            criticalLow: entry.cLow, criticalHigh: entry.cHigh },
                        codedOptions: entry.options || [] };
                } else if (entry.mode === 'coded') {
                    if (!entry.options.length) return;
                    range = { type: 'qualitative', resultMode: 'coded',
                        allowedValues: entry.options,
                        possibleValues: entry.options.map(o => o.value),
                        normalValues: entry.options.filter(o => o.role === 'normal')
                            .map(o => o.value) };
                } else {
                    range = { type: 'freeText', resultMode: 'freeText',
                        normalValues: entry.normals || [] };
                }
                if (entry.interpretation) range.interpretation = entry.interpretation;
                range.flaggingEnabled = entry.flaggingEnabled;
                dest[entry.testName] = range;
                updated++;
            });
            if (!updated) { showToast('Nothing to save — enter a range first', 'info'); return; }

            saveSharedPanelDatabase();
            if (window.lcApiSaveReferenceRanges && window.lcGetToken && window.lcGetToken()) {
                try {
                    await window.lcApiSaveReferenceRanges(editingPanelId, referenceRanges[editingPanelId]);
                } catch (e) {
                    showToast('Ranges were NOT saved on the server: ' + e.message, 'error');
                    return;
                }
            } else {
                showToast('Ranges were NOT saved: please sign in again.', 'error');
                return;
            }
            showToast('Ranges saved (' + updated + ' test(s)) for ' +
                ageGroupDisplay(editingPanelId, editingAgeGroup), 'success');
            if (window.lcUnsaved) window.lcUnsaved.clear('reference-ranges');
            closeModal('rangeEditorModal');
            renderRanges();
        }

        /* =========================================================
           AGE GROUPS (structured: from / to / unit)
        ========================================================= */
        function addAgeGroupRange() {
            const panelId = document.getElementById('rangePanelSelect').value;
            if (!panelId) { showToast('Please select a panel first', 'warning'); return; }
            ['newAgeGroupFrom', 'newAgeGroupTo', 'newAgeGroupName'].forEach(id => {
                document.getElementById(id).value = '';
            });
            document.getElementById('newAgeGroupUnit').value = 'years';
            document.getElementById('newAgeGroupSex').value = 'all';
            document.getElementById('ageGroupOverlapWarning').style.display = 'none';
            document.getElementById('addAgeGroupModal').classList.add('active');
            setTimeout(() => document.getElementById('newAgeGroupFrom').focus(), 100);
        }

        async function saveNewAgeGroup() {
            const panelId = document.getElementById('rangePanelSelect').value;
            const fromRaw = document.getElementById('newAgeGroupFrom').value.trim();
            const toRaw = document.getElementById('newAgeGroupTo').value.trim();
            const unit = document.getElementById('newAgeGroupUnit').value;
            const name = document.getElementById('newAgeGroupName').value.trim();
            const sex = document.getElementById('newAgeGroupSex').value;
            const ageFrom = fromRaw === '' ? null : Number(String(fromRaw).replace(/,/g, ''));
            const ageTo = toRaw === '' ? null : Number(String(toRaw).replace(/,/g, ''));
            if (!panelId) { showToast('No panel selected', 'error'); return; }
            if (ageFrom == null || !Number.isFinite(ageFrom) || ageFrom < 0) {
                showToast('Enter the age this group starts from, e.g. 1', 'error');
                document.getElementById('newAgeGroupFrom').focus();
                return;
            }
            if (ageTo != null && (!Number.isFinite(ageTo) || ageTo < ageFrom)) {
                showToast('Age to must be the same as or greater than age from', 'error');
                document.getElementById('newAgeGroupTo').focus();
                return;
            }
            const meta = { name: name || '', ageFrom, ageTo, ageUnit: unit, structured: true };
            const key = window.lcResultValues.ageGroupLabel(meta);
            if (!meta.name) meta.name = key;

            // Overlap warning: narrowest group wins, so overlaps are
            // allowed but the user should know.
            const blob = referenceRanges[panelId] || {};
            const overlaps = Object.keys(blob).filter(k => k !== '_meta' && k !== 'all' && k !== key)
                .filter(k => window.lcResultValues.ageGroupsOverlap(
                    meta, window.lcResultValues.ageGroupMeta(k, blob[k])));
            const warnEl = document.getElementById('ageGroupOverlapWarning');
            if (overlaps.length && warnEl.dataset.confirmedFor !== key) {
                warnEl.style.display = 'block';
                warnEl.dataset.confirmedFor = key;
                warnEl.textContent = 'This overlaps ' + overlaps.join(', ') +
                    '. The narrowest matching group wins for each patient. ' +
                    'Click Add Age Group again to continue.';
                return;
            }
            warnEl.dataset.confirmedFor = '';

            if (!referenceRanges[panelId]) referenceRanges[panelId] = {};
            if (!referenceRanges[panelId][key]) referenceRanges[panelId][key] = {};
            referenceRanges[panelId][key]._meta = meta;
            if (!referenceRanges[panelId][key][sex]) referenceRanges[panelId][key][sex] = {};
            saveSharedPanelDatabase();
            if (window.lcApiSaveReferenceRanges && window.lcGetToken && window.lcGetToken()) {
                try {
                    await window.lcApiSaveReferenceRanges(panelId, referenceRanges[panelId]);
                } catch (e) {
                    showToast('Age group was NOT saved on the server: ' + e.message, 'error');
                    return;
                }
            }
            populateAgeGroupSelect(panelId);
            document.getElementById('rangeAgeGroup').value = key;
            document.getElementById('rangeSex').value = sex;
            showToast('Age group "' + ageGroupDisplay(panelId, key) + '" added — now Edit Ranges', 'success');
            closeModal('addAgeGroupModal');
            renderRanges();
        }

        async function deleteAgeGroup(panelId, ageGroup, sex) {
            if (ageGroup === 'all' && sex === 'all') {
                showToast('All Ages / All Sexes is the fallback group and cannot be deleted', 'warning');
                return;
            }
            if (!confirm('Delete this age/sex group? Ranges in it will be removed; patients will fall back to All Ages.')) return;
            if (referenceRanges[panelId] && referenceRanges[panelId][ageGroup]) {
                if (sex === 'all') delete referenceRanges[panelId][ageGroup];
                else {
                    delete referenceRanges[panelId][ageGroup][sex];
                    const remaining = Object.keys(referenceRanges[panelId][ageGroup])
                        .filter(k => k !== '_meta');
                    if (!remaining.length) delete referenceRanges[panelId][ageGroup];
                }
                saveSharedPanelDatabase();
                if (window.lcApiSaveReferenceRanges && window.lcGetToken && window.lcGetToken()) {
                    try {
                        await window.lcApiSaveReferenceRanges(panelId, referenceRanges[panelId]);
                    } catch (e) {
                        showToast('Delete was NOT saved on the server: ' + e.message, 'error');
                        return;
                    }
                }
                populateAgeGroupSelect(panelId);
                showToast('Age group deleted', 'success');
                renderRanges();
            } else {
                showToast('Age group not found', 'error');
            }
        }

        function saveFlagSettings() {
            const settings = {
                useColorCoding: document.getElementById('useColorCoding').checked,
                showFlags: document.getElementById('showFlags').checked,
                showInterpretation: document.getElementById('showInterpretation').checked,
                useAsterisk: document.getElementById('useAsterisk').checked
            };
            localStorage.setItem('labcore_flag_settings', JSON.stringify(settings));
            showToast('Flag settings saved successfully');
        }

        function loadFlagSettings() {
            try {
                const settings = JSON.parse(localStorage.getItem('labcore_flag_settings'));
                if (settings) {
                    document.getElementById('useColorCoding').checked = settings.useColorCoding !== false;
                    document.getElementById('showFlags').checked = settings.showFlags !== false;
                    document.getElementById('showInterpretation').checked = settings.showInterpretation !== false;
                    document.getElementById('useAsterisk').checked = settings.useAsterisk !== false;
                }
            } catch (e) {}
        }

        /* =========================================================
           EXPORT / IMPORT
        ========================================================= */

        function exportConfiguration() {
            const data = { categories, panels, referenceRanges, units, exportedAt: new Date().toISOString(), version: '1.6-dual' };
            try {
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre'}_Config_${new Date().toISOString().slice(0, 10)}.json`;
                a.click();
                URL.revokeObjectURL(url);
                showToast('Configuration exported successfully', 'success');
            } catch (e) { showToast('Error exporting configuration', 'error'); }
        }

        function importConfiguration() {
            const input = document.createElement('input');
            input.type = 'file'; input.accept = '.json';
            input.onchange = function (e) {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = function (ev) {
                    try {
                        const data = JSON.parse(ev.target.result);
                        if (data.categories) categories = data.categories;
                        if (data.panels) panels = data.panels;
                        if (data.referenceRanges) referenceRanges = data.referenceRanges;
                        if (data.units) units = data.units;
                        saveSharedPanelDatabase();
                        saveUnits();
                        renderCategories();
                        populateCategorySelects();
                        populateRangeSelect();
                        renderUnitList();
                        showToast('Configuration imported successfully', 'success');
                    } catch (err) { showToast('Error importing configuration: ' + err.message, 'error'); }
                };
                reader.readAsText(file);
            };
            input.click();
        }

        function exportRanges(event) {
            const panelId = document.getElementById('rangePanelSelect').value;
            if (!panelId) { showToast('Please select a panel first', 'warning'); return; }
            const panel = panels.find(p => p.id === panelId);
            if (!panel) { showToast('Panel not found', 'error'); return; }

            const ranges = referenceRanges[panelId] || {};
            const data = [];
            Object.entries(ranges).forEach(([ageGroup, ageData]) => {
                if (ageGroup === '_meta' || !ageData) return;
                Object.entries(ageData).forEach(([sex, sexData]) => {
                    if (sex === '_meta' || !sexData) return;
                    Object.entries(sexData).forEach(([testName, range]) => {
                        data.push({
                            'Panel': panel.name, 'Panel Code': panel.code, 'Age Group': ageGroup, 'Sex': sex,
                            'Test': testName, 'Type': range.type || 'quantitative',
                            'Min': range.min !== undefined ? range.min : '',
                            'Max': range.max !== undefined ? range.max : '',
                            'Critical Low': range.criticalLow !== undefined ? range.criticalLow : '',
                            'Critical High': range.criticalHigh !== undefined ? range.criticalHigh : '',
                            'Possible Values': range.possibleValues ? range.possibleValues.join(', ') : '',
                            'Normal Values': range.normalValues ? range.normalValues.join(', ') : '',
                            'Dual Numeric Min': range.numericRange && range.numericRange.min != null ? range.numericRange.min : '',
                            'Dual Numeric Max': range.numericRange && range.numericRange.max != null ? range.numericRange.max : '',
                            'Allowed Values (with roles)': (range.allowedValues || range.codedOptions || []).map(o => o.value + ':' + (window.lcResultValues ? window.lcResultValues.normalizeRole(o.role) : o.role)).join('; '),
                            'Age From': ageData._meta && ageData._meta.ageFrom != null ? ageData._meta.ageFrom : '',
                            'Age To': ageData._meta && ageData._meta.ageTo != null ? ageData._meta.ageTo : '',
                            'Age Unit': ageData._meta ? ageData._meta.ageUnit : '',
                            'Flag': range.flag || '', 'Interpretation': range.interpretation || ''
                        });
                    });
                });
            });

            if (!data.length) { showToast('No ranges defined for this panel', 'warning'); return; }
            window.lcExportMenu(event, function () {
                return { title: 'Reference Ranges — ' + panel.name, sheetName: 'Ranges',
                    filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + `_Ranges_${panel.code}_${new Date().toISOString().slice(0, 10)}`,
                    subtitle: 'Panel: ' + panel.name + ' (' + panel.code + ')',
                    rows: data };
            });
        }


        /* =========================================================
           TEST PANEL IMPORT (CSV / Excel with preview)
        ========================================================= */
        let panelImportRows = null;
        function openPanelImport() {
            panelImportRows = null;
            document.getElementById('panelImportFile').value = '';
            document.getElementById('panelImportPreview').innerHTML = '';
            document.getElementById('panelImportCommitBtn').disabled = true;
            document.getElementById('panelImportModal').classList.add('active');
        }
        async function downloadPanelImportTemplate(format) {
            let template = null;
            try {
                template = await window.lcApiFetch('/config/panels/import/template');
            } catch (e) { showToast('Template failed: ' + e.message, 'error'); return; }
            const rows = template.rows.map(r => {
                const out = {};
                template.columns.forEach(c => { out[c] = r[c] == null ? '' : r[c]; });
                return out;
            });
            if (format === 'xlsx' && window.XLSX) {
                const ws = XLSX.utils.json_to_sheet(rows, { header: template.columns });
                const wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, ws, 'Panels');
                XLSX.writeFile(wb, 'labcore-panel-import-template.xlsx');
            } else {
                const escCsv = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
                const csv = [template.columns.join(',')]
                    .concat(rows.map(r => template.columns.map(c => escCsv(r[c])).join(',')))
                    .join('\n');
                const blob = new Blob(['\ufeff' + csv], { type: 'text/csv' });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = 'labcore-panel-import-template.csv';
                a.click();
                URL.revokeObjectURL(a.href);
            }
            showToast('Template downloaded — one row per parameter', 'success');
        }
        function parsePanelImportFile(file) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(new Error('Could not read the file'));
                if (/\.xlsx?$/i.test(file.name)) {
                    reader.onload = ev => {
                        try {
                            const wb = XLSX.read(new Uint8Array(ev.target.result), { type: 'array' });
                            const ws = wb.Sheets[wb.SheetNames[0]];
                            resolve(XLSX.utils.sheet_to_json(ws, { defval: '' }));
                        } catch (e) { reject(new Error('Excel file could not be read: ' + e.message)); }
                    };
                    reader.readAsArrayBuffer(file);
                } else {
                    reader.onload = ev => {
                        try {
                            const wb = XLSX.read(String(ev.target.result), { type: 'string' });
                            const ws = wb.Sheets[wb.SheetNames[0]];
                            resolve(XLSX.utils.sheet_to_json(ws, { defval: '' }));
                        } catch (e) { reject(new Error('CSV file could not be read: ' + e.message)); }
                    };
                    reader.readAsText(file);
                }
            });
        }
        async function previewPanelImport() {
            const file = document.getElementById('panelImportFile').files[0];
            const box = document.getElementById('panelImportPreview');
            if (!file) { showToast('Choose a CSV or Excel file first', 'warning'); return; }
            box.innerHTML = '<p style="font-size:12px;color:var(--lc-muted);">Checking rows…</p>';
            try {
                panelImportRows = await parsePanelImportFile(file);
                const mode = document.getElementById('panelImportMode').value;
                const result = await window.lcApiFetch('/config/panels/import/preview', {
                    method: 'POST',
                    body: JSON.stringify({ rows: panelImportRows, mode })
                });
                const s = result.summary;
                let html = '<p style="font-size:13px;"><strong>' + s.rows + ' row(s)</strong> · ' +
                    s.panels + ' panel(s): ' + s.create + ' new, ' + s.update + ' update, ' +
                    s.skip + ' skipped · ' + s.parameters + ' parameter(s)</p>';
                if (result.errors.length) {
                    html += '<p class="import-error" style="font-size:12px;font-weight:700;">' +
                        result.errors.length + ' problem(s) — nothing will be saved until you fix them, ' +
                        'or import only the ' + s.validRows + ' valid row(s):</p>' +
                        '<table class="import-preview-table"><thead><tr><th>Row</th><th>Problem</th></tr></thead><tbody>' +
                        result.errors.map(e => '<tr><td>' + e.row + '</td><td class="import-error">' +
                            escapeHtml(e.message) + '</td></tr>').join('') + '</tbody></table>' +
                        '<button class="btn btn-sm" style="margin-top:10px;" onclick="commitPanelImport(true)">' +
                        'Import only valid rows</button>';
                }
                if (result.warnings && result.warnings.length) {
                    html += '<table class="import-preview-table" style="margin-top:10px;"><tbody>' +
                        result.warnings.map(w => '<tr><td>' + w.row + '</td><td class="import-warning">' +
                            escapeHtml(w.message) + '</td></tr>').join('') + '</tbody></table>';
                }
                if (result.panels.length) {
                    html += '<table class="import-preview-table" style="margin-top:10px;">' +
                        '<thead><tr><th>Action</th><th>Panel</th><th>Department</th><th>Parameters</th></tr></thead><tbody>' +
                        result.panels.map(p => '<tr><td>' + escapeHtml(p.action) + '</td><td><strong>' +
                            escapeHtml(p.panelName) + '</strong> (' + escapeHtml(p.panelCode) + ')</td><td>' +
                            escapeHtml(p.department) + '</td><td>' + escapeHtml(p.parameters.join(', ')) +
                            '</td></tr>').join('') + '</tbody></table>';
                }
                box.innerHTML = html;
                document.getElementById('panelImportCommitBtn').disabled = result.errors.length > 0;
            } catch (e) {
                box.innerHTML = '<p class="import-error" style="font-size:12px;">' + escapeHtml(e.message) + '</p>';
                document.getElementById('panelImportCommitBtn').disabled = true;
            }
        }
        async function commitPanelImport(validOnly) {
            if (!panelImportRows) { showToast('Preview the file first', 'warning'); return; }
            const mode = document.getElementById('panelImportMode').value;
            try {
                const result = await window.lcApiFetch('/config/panels/import', {
                    method: 'POST',
                    body: JSON.stringify({ rows: panelImportRows, mode, confirmValidOnly: Boolean(validOnly) })
                });
                const done = result.applied.filter(a => a.action !== 'skip').length;
                const skipped = result.applied.filter(a => a.action === 'skip').length;
                showToast('Import complete: ' + done + ' panel(s) saved' +
                    (skipped ? ', ' + skipped + ' skipped' : '') +
                    '. New panels need pricing in Price Management.', 'success');
                closeModal('panelImportModal');
                if (typeof window.lcReloadPanelsFromServer === 'function') {
                    await window.lcReloadPanelsFromServer();
                } else {
                    location.reload();
                }
            } catch (e) {
                showToast('Import failed: ' + e.message, 'error');
            }
        }
        function panelImportFormatRows() {
            const rows = [];
            panels.filter(p => p.status === 'active').forEach(panel => {
                const cat = categories.find(c => c.id === panel.categoryId);
                const blob = referenceRanges[panel.id] || {};
                getUniquePanelTests(panel).forEach(test => {
                    const cfg = getTestConfigByName(test.name) || test;
                    const mode = test.resultMode || cfg.resultMode ||
                        (test.resultType === 'quantitative' ? 'numeric' : 'coded');
                    const rangeRows = [];
                    Object.entries(blob).forEach(([ageKey, bySex]) => {
                        if (ageKey === '_meta' || !bySex) return;
                        Object.entries(bySex).forEach(([sexKey, byAnalyte]) => {
                            if (sexKey === '_meta' || !byAnalyte || !byAnalyte[test.name]) return;
                            rangeRows.push({ ageKey, sexKey, range: byAnalyte[test.name],
                                meta: bySex._meta || null });
                        });
                    });
                    const emit = (ageKey, sexKey, range, meta) => {
                        range = range || {};
                        const nr = range.numericRange || cfg.numericRange || range;
                        const opts = mode === 'dual'
                            ? (range.codedOptions || cfg.codedOptions || [])
                            : codedOptionsOf(range, cfg);
                        rows.push({
                            panel_name: panel.name, panel_code: panel.code,
                            department: cat ? cat.name : (panel.department || ''),
                            parameter_name: test.name, parameter_code: test.code || '',
                            result_mode: mode, unit: test.unit || '',
                            min: nr.min != null ? nr.min : '', max: nr.max != null ? nr.max : '',
                            critical_low: nr.criticalLow != null ? nr.criticalLow : '',
                            critical_high: nr.criticalHigh != null ? nr.criticalHigh : '',
                            age_group: ageKey,
                            age_from: meta && meta.ageFrom != null ? meta.ageFrom : '',
                            age_to: meta && meta.ageTo != null ? meta.ageTo : '',
                            age_unit: meta ? meta.ageUnit : '',
                            sex: sexKey,
                            allowed_values: (mode === 'coded' || mode === 'dual')
                                ? opts.map(o => o.value + ':' +
                                    (window.lcResultValues ? window.lcResultValues.normalizeRole(o.role) : o.role)).join('; ')
                                : '',
                            normal_values: mode === 'freeText'
                                ? (range.normalValues || cfg.normalValues || []).join(', ') : '',
                            interpretation: range.interpretation || '',
                            tat_value: panel.tatValue != null ? panel.tatValue : '',
                            tat_unit: panel.tatUnit || '',
                            specimen_type: panel.specimenType || '',
                            container: panel.container || '',
                            description: panel.description || '',
                            default_comment: panel.defaultComment || ''
                        });
                    };
                    if (rangeRows.length) rangeRows.forEach(r => emit(r.ageKey, r.sexKey, r.range, r.meta));
                    else emit('all', 'all', null, null);
                });
            });
            return rows;
        }
        function exportPanelsForImport(event) {
            const rows = panelImportFormatRows();
            if (!rows.length) { showToast('No panels to export', 'warning'); return; }
            window.lcExportMenu(event, function () {
                return { title: 'Test Panels (import format)', sheetName: 'Panels', noStamp: true,
                    filename: (window.lcFacilitySlug ? window.lcFacilitySlug() : 'diagnostic-centre') +
                        '_Panels_Import_Format_' + new Date().toISOString().slice(0, 10),
                    subtitle: rows.length + ' parameter row(s) — edit and re-import',
                    rows };
            });
        }


        /* =========================================================
           DARK MODE
        ========================================================= */

        function toggleDarkMode() {
            const html = document.documentElement;
            const isDark = html.getAttribute('data-theme') === 'dark';
            if (isDark) { html.removeAttribute('data-theme'); localStorage.setItem('labcore_theme', 'light'); showToast('Light mode enabled', 'info'); }
            else { html.setAttribute('data-theme', 'dark'); localStorage.setItem('labcore_theme', 'dark'); showToast('Dark mode enabled', 'info'); }
        }

        function loadTheme() {
            const theme = localStorage.getItem('labcore_theme');
            if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        }

        /* =========================================================
           MODAL HELPERS
        ========================================================= */

        // v8.9.15: unsaved-changes protection for the editors.
        var UNSAVED_SCOPES = {
          panelModal: ['test-panel', 'the Test Panel editor'],
          rangeEditorModal: ['reference-ranges', 'the Reference Range editor'],
          editTestModal: ['test-parameter', 'the Test Parameter editor']
        };
        function closeModal(id) {
          var scope = UNSAVED_SCOPES[id];
          if (scope && window.lcUnsaved && !window.lcUnsaved.confirmDiscard(scope[0])) return;
          document.getElementById(id).classList.remove('active');
        }
        function guardUnsavedEditors() {
          if (!window.lcUnsaved) return;
          Object.keys(UNSAVED_SCOPES).forEach(function (id) {
            window.lcUnsaved.guard(UNSAVED_SCOPES[id][0], UNSAVED_SCOPES[id][1], '#' + id);
          });
        }
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', guardUnsavedEditors);
        } else { guardUnsavedEditors(); }

        document.querySelectorAll('.modal-overlay').forEach(modal => {
            modal.addEventListener('click', function (e) {
                if (e.target === this) this.classList.remove('active');
            });
        });

        /* =========================================================
           KEYBOARD
        ========================================================= */

        document.addEventListener('keydown', function (e) {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                const modal = document.querySelector('.modal-overlay.active');
                if (modal) { e.preventDefault(); const btn = modal.querySelector('.btn-primary, .btn-success'); if (btn) btn.click(); }
            }
            if (e.key === 'Escape') {
                const modal = document.querySelector('.modal-overlay.active');
                if (modal) { const btn = modal.querySelector('.close-btn'); if (btn) btn.click(); }
            }
        });

        /* =========================================================
           PRICING
        ========================================================= */

        function renderPricing() {
            const canEdit = canEditPricesHere();
            const canEditLab = canEditPriceCategoryHere('labTests');
            const services = window.lcGetAllServices ? window.lcGetAllServices() : {};
            const servicesContainer = document.getElementById('pricingServices');
            if (servicesContainer) {
                servicesContainer.innerHTML = Object.entries(services).map(([key, value]) => `
                    <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--lc-bg);border-radius:4px;">
                        <span style="flex:1;font-size:12px;font-weight:600;">${value.name}</span>
                        <span style="font-size:11px;color:var(--lc-muted);">${value.code || ''}</span>
                        <input type="number" step="0.01" min="0" value="${value.price}" data-category="services" data-key="${key}" onchange="updatePriceInput(this)" ${canEdit ? '' : 'disabled title="View only — admin/receptionist edit every price; Lab Scientist/Lab Manager add/update Laboratory prices"'} style="width:80px;padding:4px 6px;border:1px solid var(--lc-border);border-radius:4px;font-size:12px;text-align:right;">
                        <button class="btn btn-sm btn-danger" onclick="removePricingItem('services','${key}')" style="padding:2px 6px;font-size:10px;${canEdit ? '' : 'display:none;'}">✕</button>
                    </div>
                `).join('');
            }

            const labTests = window.lcGetAllLabTests ? window.lcGetAllLabTests() : {};
            const labContainer = document.getElementById('pricingLabTests');
            if (labContainer) {
                labContainer.innerHTML = Object.entries(labTests).map(([key, value]) => `
                    <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--lc-bg);border-radius:4px;">
                        <span style="flex:1;font-size:11px;font-weight:600;">${key}</span>
                        <span style="font-size:10px;color:var(--lc-muted);">${value.category || ''}</span>
                        <input type="number" step="0.01" min="0" value="${value.price}" data-category="labTests" data-key="${key}" onchange="updatePriceInput(this)" ${canEditLab ? '' : 'disabled title="View only — admin/receptionist edit every price; Lab Scientist/Lab Manager add/update Laboratory prices"'} style="width:80px;padding:4px 6px;border:1px solid var(--lc-border);border-radius:4px;font-size:12px;text-align:right;">
                        <button class="btn btn-sm btn-danger" onclick="removePricingItem('labTests','${key}')" style="padding:2px 6px;font-size:10px;${canEdit ? '' : 'display:none;'}">✕</button>
                    </div>
                `).join('');
            }

            const imaging = window.lcGetAllImaging ? window.lcGetAllImaging() : {};
            const imagingContainer = document.getElementById('pricingImaging');
            if (imagingContainer) {
                imagingContainer.innerHTML = Object.entries(imaging).map(([key, value]) => `
                    <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--lc-bg);border-radius:4px;">
                        <span style="flex:1;font-size:11px;font-weight:600;">${key}</span>
                        <span style="font-size:10px;color:var(--lc-muted);">${value.category || ''}</span>
                        <input type="number" step="0.01" min="0" value="${value.price}" data-category="imaging" data-key="${key}" onchange="updatePriceInput(this)" ${canEdit ? '' : 'disabled title="View only — admin/receptionist edit every price; Lab Scientist/Lab Manager add/update Laboratory prices"'} style="width:80px;padding:4px 6px;border:1px solid var(--lc-border);border-radius:4px;font-size:12px;text-align:right;">
                        <button class="btn btn-sm btn-danger" onclick="removePricingItem('imaging','${key}')" style="padding:2px 6px;font-size:10px;${canEdit ? '' : 'display:none;'}">✕</button>
                    </div>
                `).join('');
            }

            const pharmacy = window.lcGetAllPharmacy ? window.lcGetAllPharmacy() : {};
            const pharmacyContainer = document.getElementById('pricingPharmacy');
            if (pharmacyContainer) {
                pharmacyContainer.innerHTML = Object.entries(pharmacy).map(([key, value]) => `
                    <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--lc-bg);border-radius:4px;">
                        <span style="flex:1;font-size:11px;font-weight:600;">${key}</span>
                        <input type="number" step="0.01" min="0" value="${value.price}" data-category="pharmacy" data-key="${key}" onchange="updatePriceInput(this)" ${canEdit ? '' : 'disabled title="View only — admin/receptionist edit every price; Lab Scientist/Lab Manager add/update Laboratory prices"'} style="width:80px;padding:4px 6px;border:1px solid var(--lc-border);border-radius:4px;font-size:12px;text-align:right;">
                        <button class="btn btn-sm btn-danger" onclick="removePricingItem('pharmacy','${key}')" style="padding:2px 6px;font-size:10px;${canEdit ? '' : 'display:none;'}">✕</button>
                    </div>
                `).join('');
            }
        }

        function updatePriceInput(input) {
            const category = input.dataset.category;
            if (!canEditPriceCategoryHere(category)) { showToast(PRICE_LOCK_MSG, 'warning'); renderPricing(); return; }
            const key = input.dataset.key;
            const price = parseFloat(input.value);
            if (isNaN(price) || price < 0) { input.style.borderColor = '#B3261E'; showToast('Please enter a valid price', 'error'); return; }
            input.style.borderColor = 'var(--lc-border)';
            if (window.lcUpdatePrice) {
                window.lcUpdatePrice(category, key, price);
                input.style.borderColor = '#2B7A4B';
                setTimeout(() => input.style.borderColor = 'var(--lc-border)', 1500);
            }
        }

        function saveAllPrices() {
            if (!canEditPricesHere()) { showToast(PRICE_LOCK_MSG, 'warning'); return; }
            showToast('All prices saved successfully', 'success');
        }

        function resetAllPrices() {
            if (!canEditPricesHere()) { showToast(PRICE_LOCK_MSG, 'warning'); return; }
            if (!confirm('Reset all prices to default values?')) return;
            if (window.lcResetPrices) { window.lcResetPrices(); renderPricing(); showToast('Prices reset to defaults', 'info'); }
        }

        function exportPrices() {
            if (window.lcExportPrices) {
                const data = window.lcExportPrices();
                const blob = new Blob([data], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url; a.download = `${window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre'}_Prices_${new Date().toISOString().slice(0,10)}.json`;
                a.click(); URL.revokeObjectURL(url);
                showToast('Prices exported', 'success');
            }
        }

        function importPrices() {
            if (!canEditPricesHere()) { showToast(PRICE_LOCK_MSG, 'warning'); return; }
            const input = document.createElement('input');
            input.type = 'file'; input.accept = '.json';
            input.onchange = function (e) {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = function (ev) {
                    try {
                        if (window.lcImportPrices) { window.lcImportPrices(ev.target.result); renderPricing(); showToast('Prices imported successfully', 'success'); }
                    } catch (err) { showToast('Error importing prices: ' + err.message, 'error'); }
                };
                reader.readAsText(file);
            };
            input.click();
        }

        function addPricingItem(category) {
            if (!canEditPriceCategoryHere(category === 'labPanels' ? 'labTests' : category)) { showToast(PRICE_LOCK_MSG, 'warning'); return; }
            const names = {
                'services': 'Service Name (e.g., Dental Checkup)',
                'labPanels': 'Panel Name (e.g., Full Blood Count)',
                'labTests': 'Test Name (e.g., Vitamin D)',
                'imaging': 'Imaging Name (e.g., Bone Density Scan)',
                'pharmacy': 'Medication Name (e.g., Vitamin C 1000mg)'
            };
            const name = prompt('Enter the ' + names[category] + ':');
            if (!name || !name.trim()) return;
            const price = prompt('Enter the price (GHS):', '0.00');
            if (price === null) return;
            const priceNum = parseFloat(price);
            if (isNaN(priceNum) || priceNum < 0) { showToast('Please enter a valid price', 'error'); return; }
            if (window.lcAddPriceEntry) {
                window.lcAddPriceEntry(category, name.trim(), {
                    price: priceNum,
                    code: name.trim().toUpperCase().replace(/\s+/g, '-'),
                    category: 'Custom'
                });
                renderPricing();
                showToast('Added ' + name.trim() + ' with price GHS ' + priceNum.toFixed(2), 'success');
            }
        }

        function removePricingItem(category, key) {
            if (!canEditPricesHere()) { showToast(PRICE_LOCK_MSG, 'warning'); return; }
            if (!confirm('Remove "' + key + '" from pricing?')) return;
            if (window.lcRemovePriceEntry) {
                window.lcRemovePriceEntry(category, key);
                renderPricing();
                showToast('Removed ' + key, 'info');
            }
        }

        /* =========================================================
           INIT
        ========================================================= */

        (function applyPricingPermissions() {
            var t = document.getElementById('pricingHowItWorksText');
            if (canEditPricesHere()) {
                if (t) t.textContent = 'You can edit prices here, or in Price Management. New panels show as Needs pricing until a price is set.';
                return;
            }
            if (canEditLabPricesHere()) {
                if (t) t.textContent = 'You can add and update Laboratory prices here or in Price Management. Other categories are view-only; deleting/clearing prices stays with admin/receptionist.';
                ['[onclick="importPrices()"]',
                 '[onclick="resetAllPrices()"]'].forEach(function (sel) {
                    document.querySelectorAll(sel).forEach(function (el) { el.style.display = 'none'; });
                });
                document.querySelectorAll('[onclick^="addPricingItem"]').forEach(function (el) {
                    if (!/labTests|labPanels/.test(el.getAttribute('onclick') || '')) {
                        el.style.display = 'none';
                    }
                });
                return;
            }
            ['[onclick="saveAllPrices()"]', '[onclick="importPrices()"]',
             '[onclick="resetAllPrices()"]'].forEach(function (sel) {
                document.querySelectorAll(sel).forEach(function (el) { el.style.display = 'none'; });
            });
            document.querySelectorAll('[onclick^="addPricingItem"]').forEach(function (el) {
                el.style.display = 'none';
            });
        })();

        loadSharedPanelDatabase();
        populateUnitSelect();
        renderUnitList();
        renderCategories();
        populateCategorySelects();
        populateRangeSelect();
        const requestedTab = new URLSearchParams(window.location.search).get('tab');
        if (requestedTab) {
            const tabButton = document.querySelector('.tab[data-tab="' + requestedTab + '"]');
            if (tabButton) tabButton.click();
        }

        console.log('🏥 LabCore Test Panel Configuration System Ready (v1.6 — dual-mode)');
        console.log(`📂 ${categories.length} categories`);
        console.log(`📋 ${panels.length} panels`);
        console.log(`📊 ${Object.keys(referenceRanges).length} panels with ranges`);
        if (window.lcDualMode) {
            console.log('🔀 Dual-mode engine loaded — criteria v' + window.lcDualMode.version);
        }

        document.addEventListener('DOMContentLoaded', function () {
            const pn = document.getElementById('panelName');
            const tn = document.getElementById('newTestName');
            if (pn) pn.addEventListener('input', generatePanelCode);
            if (tn) tn.addEventListener('input', generateTestCode);
            loadTheme();
            loadFlagSettings();
        });
            /* =========================================================
       SERVER SYNC — pull panels, ranges, units from backend
    ========================================================= */
    async function syncFromServer() {
      if (!window.lcApiGetPanels || !window.lcGetToken || !window.lcGetToken()) {
        console.log('[config] adapter not ready, using localStorage');
        return;
      }
      try {
        const [serverPanels, serverRanges, serverUnits, serverCategories] = await Promise.all([
          window.lcApiGetPanels(),
          window.lcApiGetReferenceRanges(),
          window.lcApiGetUnits(),
          window.lcApiGetPanelCategories ? window.lcApiGetPanelCategories().catch(function(){ return []; }) : Promise.resolve([])
        ]);
        if (Array.isArray(serverCategories) && serverCategories.length) {
          const byCat = {};
          categories.forEach(c => { byCat[c.id] = c; });
          serverCategories.forEach(c => { byCat[c.id] = c; });
          categories = Object.values(byCat);
        }

        const byId = {};
        (serverPanels || []).forEach(p => { if (p && p.id) byId[p.id] = p; });
        panels.forEach(p => { if (p && p.id && !byId[p.id]) byId[p.id] = p; });
        panels = Object.values(byId);

        if (Array.isArray(serverUnits) && serverUnits.length) {
          units = serverUnits;
        }

        if (serverRanges && typeof serverRanges === 'object') {
          Object.keys(serverRanges).forEach(pid => {
            referenceRanges[pid] = serverRanges[pid];
          });
        }

        try { localStorage.setItem('labcore_panels', JSON.stringify(panels)); } catch (e) {}
        try { localStorage.setItem('labcore_units', JSON.stringify(units)); } catch (e) {}
        try { localStorage.setItem('labcore_reference_ranges', JSON.stringify(referenceRanges)); } catch (e) {}

        renderCategories();
        populateCategorySelects();
        populateRangeSelect();
        populateUnitSelect();
        renderUnitList();
        renderPanels();

        console.log('[config] loaded from server: ' +
          (serverPanels || []).length + ' panels, ' +
          Object.keys(serverRanges || {}).length + ' range groups, ' +
          (serverUnits || []).length + ' units');
        const syncEl = document.getElementById('panelSyncState');
        if (syncEl) { syncEl.textContent = '✓ Loaded from server — all departments shown'; syncEl.className = 'panel-sync ok'; }
      } catch (e) {
        console.warn('[config] server sync failed:', e.message);
        const syncEl = document.getElementById('panelSyncState');
        if (syncEl) { syncEl.innerHTML = 'Could not load saved panels from the server. <button type="button" class="btn btn-sm" onclick="location.reload()">Retry</button>'; syncEl.className = 'panel-sync err'; }
        renderPanels();
      }
    }
    window.lcReloadPanelsFromServer = syncFromServer;
    syncFromServer();
