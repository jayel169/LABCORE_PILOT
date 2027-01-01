/* Extracted verbatim from lab-reception.html inline <script> (v2, 2026-12-23).
   Loaded as a classic script at the same position, so execution order
   and global scope are unchanged. */

        /* =========================================================
           GLOBAL VARIABLES
        ========================================================= */

        let visits = [];
        let selectedVisitIndex = null;

        /* v8.9.3 deep link: lab-reception.html?patientId=…&visitId=…
           (e.g. from a notification) highlights that visit's row. */
        var deepLinkParams = new URLSearchParams(window.location.search);
        var deepLinkPatientId = deepLinkParams.get('patientId') || deepLinkParams.get('patient') || '';
        var deepLinkVisitId = deepLinkParams.get('visitId') || deepLinkParams.get('visit') || '';
        var deepLinkScrolled = false;
        function isDeepLinkVisit(visit) {
            if (deepLinkVisitId) return String(visit.visitId) === String(deepLinkVisitId) ||
                String(visit.encounterIdForStorage || '') === String(deepLinkVisitId);
            if (deepLinkPatientId) return String(visit.patientId) === String(deepLinkPatientId) ||
                String(visit.patientIdForStorage || '') === String(deepLinkPatientId);
            return false;
        }

        /* v8.9.6: no local specimen counter. Specimen numbers are
           issued by the server at registration (omit the ID, use the
           returned number) so an issued ID is never reused. */

        /* =========================================================
           TEST → SPECIMEN MAPPING
        ========================================================= */

        var testSpecimenMap = {
            "Full Blood Count": { specimen: "Whole Blood", container: "EDTA Tube" },
            "FBC": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Full Blood Count (FBC)": { specimen: "Whole Blood", container: "EDTA Tube" },
            "U&E": { specimen: "Serum", container: "Plain Tube" },
            "LFT": { specimen: "Serum", container: "Plain Tube" },
            "Liver Function Test": { specimen: "Serum", container: "Plain Tube" },
            "LIVER FUNCTION TEST": { specimen: "Serum", container: "Plain Tube" },
            "Liver Function Panel": { specimen: "Serum", container: "Plain Tube" },
            "CRP": { specimen: "Serum", container: "Plain Tube" },
            "Malaria RDT": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Malaria Panel": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Malaria Microscopy": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Malaria Profiel": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Blood Film": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Lipid Profile": { specimen: "Serum", container: "Plain Tube" },
            "Fasting Blood Glucose": { specimen: "Plasma", container: "Fluoride Oxalate Tube" },
            "PT": { specimen: "Citrated Blood", container: "Citrate Tube" },
            "APTT": { specimen: "Citrated Blood", container: "Citrate Tube" },
            "HbA1c": { specimen: "Whole Blood", container: "EDTA Tube" },
            "HIV 1/2": { specimen: "Serum", container: "Plain Tube" },
            "HIV Screening": { specimen: "Serum", container: "Plain Tube" },
            "HIV 1/2 Ag/Ab": { specimen: "Serum", container: "Plain Tube" },
            "HBsAg": { specimen: "Serum", container: "Plain Tube" },
            "HCV": { specimen: "Serum", container: "Plain Tube" },
            "Syphilis": { specimen: "Serum", container: "Plain Tube" },
            "Hepatitis B Panel": { specimen: "Serum", container: "Plain Tube" },
            "Retroviral screening": { specimen: "Serum", container: "Plain Tube" },
            "HIV": { specimen: "Serum", container: "Plain Tube" },
            "Malaria": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Retro": { specimen: "Serum", container: "Plain Tube" },
            "Urinalysis": { specimen: "Urine", container: "Sterile Universal Container" },
            "Stool R/E": { specimen: "Stool", container: "Sterile Universal Container" },
            "Stool MCS": { specimen: "Stool", container: "Sterile Universal Container" },
            "Sputum MCS": { specimen: "Sputum", container: "Sterile Universal Container" },
            "H. pylori": { specimen: "Stool", container: "Sterile Universal Container" },
            "Chlamydia": { specimen: "Swab", container: "Swab Transport Medium" },
            "Gonorrhoea": { specimen: "Swab", container: "Swab Transport Medium" },
            "Widal Test": { specimen: "Serum", container: "Plain Tube" },
            "Renal Function Test": { specimen: "Serum", container: "Plain Tube" },
            "G6PD (Qualitative)": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Hemoglobin Electrophoresis": { specimen: "Whole Blood", container: "EDTA Tube" },
            "ABO Group": { specimen: "Whole Blood", container: "EDTA Tube" },
            "hCG": { specimen: "Urine", container: "Sterile Universal Container" },
            "esr": { specimen: "Whole Blood", container: "EDTA Tube" },
            "Lipase": { specimen: "Serum", container: "Plain Tube" },
            "Magnesium": { specimen: "Serum", container: "Plain Tube" },
            "klebsiella": { specimen: "Stool", container: "Sterile Universal Container" }
        };

        /* =========================================================
           SPECIMEN HELPERS
        ========================================================= */

        function getTestSpecimenInfo(testName) {
            var mapping = testSpecimenMap[testName];
            if (mapping) return mapping;
            var lowerName = String(testName || "").toLowerCase();
            for (var key in testSpecimenMap) {
                if (key.toLowerCase() === lowerName) return testSpecimenMap[key];
            }
            return { specimen: "Unknown", container: "" };
        }



        var DEFAULT_CONTAINERS = [
            "EDTA Tube", "SST Tube", "Plain Tube", "Citrate Tube", "Heparin Tube",
            "Fluoride Oxalate Tube", "Sterile Container", "Stool Container", "Urine Container",
            "Swab Transport Medium", "Blood Culture Bottle", "Other"
        ];
        function loadContainers() {
            var saved = [];
            try { saved = JSON.parse(localStorage.getItem("labcore_containers") || "[]"); } catch (e) { saved = []; }
            var all = DEFAULT_CONTAINERS.slice();
            (saved || []).forEach(function (t) { if (t && all.indexOf(t) < 0) all.push(t); });
            return all;
        }
        function rememberContainer(name) {
            name = String(name || "").trim();
            if (!name) return;
            var saved = [];
            try { saved = JSON.parse(localStorage.getItem("labcore_containers") || "[]"); } catch (e) { saved = []; }
            if (saved.indexOf(name) < 0 && DEFAULT_CONTAINERS.indexOf(name) < 0) {
                saved.push(name);
                localStorage.setItem("labcore_containers", JSON.stringify(saved));
            }
        }
        function searchContainers(input) {
            var list = input.parentNode.querySelector(".container-type-list");
            if (!list) return;
            var q = input.value.trim().toLowerCase();
            var types = loadContainers().filter(function (t) { return !q || t.toLowerCase().indexOf(q) >= 0; }).slice(0, 8);
            if (!types.length) { list.style.display = "none"; return; }
            list.innerHTML = types.map(function (t) {
                return '<div style="padding:6px 10px;cursor:pointer" onmousedown="pickContainer(this, \'' + t.replace(/'/g, "") + '\')">' + t + '</div>';
            }).join("");
            list.style.display = "block";
        }
        function pickContainer(el, name) {
            var input = el.parentNode.parentNode.querySelector(".group-container");
            if (input) input.value = name;
            el.parentNode.style.display = "none";
        }

        var DEFAULT_SPECIMEN_TYPES = ["Whole Blood","Serum","Plasma","Citrated Blood","Urine","Stool","Swab","Sputum","Unknown","Other"];
        function loadSpecimenTypes() {
            var saved = [];
            try { saved = JSON.parse(localStorage.getItem("labcore_specimen_types") || "[]"); } catch (e) { saved = []; }
            var all = DEFAULT_SPECIMEN_TYPES.slice();
            (saved || []).forEach(function (t) {
                if (t && all.indexOf(t) < 0) all.push(t);
            });
            return all;
        }
        function rememberSpecimenType(name) {
            name = String(name || "").trim();
            if (!name) return;
            var saved = [];
            try { saved = JSON.parse(localStorage.getItem("labcore_specimen_types") || "[]"); } catch (e) { saved = []; }
            if (saved.indexOf(name) < 0 && DEFAULT_SPECIMEN_TYPES.indexOf(name) < 0) {
                saved.push(name);
                localStorage.setItem("labcore_specimen_types", JSON.stringify(saved));
            }
        }
        function searchSpecimenTypes(input) {
            var list = input.parentNode.querySelector(".specimen-type-list");
            if (!list) return;
            var q = input.value.trim().toLowerCase();
            var types = loadSpecimenTypes().filter(function (t) {
                return !q || t.toLowerCase().indexOf(q) >= 0;
            }).slice(0, 8);
            if (!types.length) { list.style.display = "none"; return; }
            list.innerHTML = types.map(function (t) {
                return '<div style="padding:6px 10px;cursor:pointer" onmousedown="pickSpecimenType(this, \'' + t.replace(/'/g, "") + '\')">' + t + '</div>';
            }).join("");
            list.style.display = "block";
        }
        function pickSpecimenType(el, name) {
            var input = el.parentNode.parentNode.querySelector(".group-specimen-type");
            if (input) input.value = name;
            el.parentNode.style.display = "none";
        }

        function normalizeSpecimen(specimen) {
            var value = String(specimen || "").toLowerCase();
            if (value.includes("edta") || value.includes("whole blood")) return "Whole Blood";
            if (value.includes("citrate") || value.includes("citrated")) return "Citrated Blood";
            if (value.includes("serum")) return "Serum";
            if (value.includes("plasma")) return "Plasma";
            if (value.includes("urine")) return "Urine";
            if (value.includes("stool")) return "Stool";
            if (value.includes("swab")) return "Swab";
            if (value.includes("sputum")) return "Sputum";
            if (value.includes("unknown")) return "Unknown";
            return specimen || "Unknown";
        }

        function specimenDefaultContainer(specimen) {
            var norm = normalizeSpecimen(specimen);
            if (norm === "Whole Blood") return "EDTA Tube";
            if (norm === "Citrated Blood") return "Citrate Tube";
            if (norm === "Serum") return "SST Tube";
            if (norm === "Plasma") return "Heparin Tube";
            if (norm === "Urine") return "Urine Container";
            if (norm === "Stool") return "Stool Container";
            if (norm === "Sputum" || norm === "Swab") return "Sterile Container";
            return "Plain Tube";
        }

        /* =========================================================
           LOAD VISITS
        ========================================================= */

        function loadVisitsFromStorage() {
            var patients = JSON.parse(localStorage.getItem("hms_patients_v3") || "[]");
            var list = [];

            patients.forEach(function (patient) {
                if (!patient.encounters || patient.encounters.length === 0) return;

                patient.encounters.forEach(function (enc) {
                    if (!enc.orders || enc.orders.length === 0) return;

                    var labOrders = enc.orders.filter(function (o) {
                        var type = String(o.type || "").toLowerCase().trim();
                        return (type === "laboratory" || type === "lab");
                    });
                    if (labOrders.length === 0) return;

                    var tests = labOrders.map(function (o) {
                        var rawStatus = String(o.status || "Pending").trim();
                        var status = normalizeOrderStatus(rawStatus, o);
                        var testName = o.item || o.test || o.name || "Unknown Test";
                        var specInfo = getTestSpecimenInfo(testName);

                        return {
                            name: testName,
                            requestDate: enc.date || (enc.createdAt || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
                            status: status,
                            specimenId: o.specimenId || null,
                            specimenType: o.specimenType || specInfo.specimen || null,
                            specimenReceivedDate: o.specimenReceivedDate || null,
                            specimenReceivedTime: o.specimenReceivedTime || null,
                            container: o.container || specInfo.container || null,
                            specimenCondition: o.specimenCondition || null,
                            receivedFrom: o.receivedFrom || null,
                            receivedBy: o.receivedBy || null,
                            remarks: o.remarks || "",
                            orderIndex: enc.orders.indexOf(o)
                        };
                    });

                    list.push({
                        visitId: enc.visitId || enc.id || "Unknown",
                        patientId: patient.id || patient.patientId || "Unknown",
                        name: patient.fullName || patient.name || "Unknown Patient",
                        age: ageFromDob(patient.dob || patient.dateOfBirth),
                        gender: patient.sex || patient.gender || "",
                        doctor: enc.referringDoctorName || enc.referringDoctor || enc.requestingDoctor || enc.consultant || enc.doctor || enc.physician || "—",
                        priority: enc.priority || labOrders[0].priority || "Normal",
                        requestDate: enc.date || (enc.createdAt || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
                        tests: tests,
                        patientIdForStorage: patient.id || patient.patientId,
                        encounterIdForStorage: enc.visitId || enc.id
                    });
                });
            });

            list.sort(function (a, b) {
                return (b.requestDate || "").localeCompare(a.requestDate || "");
            });
            return list;
        }

        async function refreshPatientsFromServer() {
            if (!window.lcApiGetPatients || !window.lcApiGetLabOrders ||
                !window.lcGetToken || !window.lcGetToken()) return;
            try {
                var results = await Promise.all([
                    window.lcApiGetPatients(),
                    window.lcApiGetLabOrders(2000)
                ]);
                var serverPatients = results[0];
                var serverOrders = results[1];
                var ordersByEncounter = new Map();
                serverOrders.forEach(function (order) {
                    var key = String(order.patientId) + '|' + String(order.encounterId);
                    if (!ordersByEncounter.has(key)) ordersByEncounter.set(key, []);
                    ordersByEncounter.get(key).push(order);
                });

                serverPatients.forEach(function (patient) {
                    (patient.encounters || []).forEach(function (encounter) {
                        var key = String(patient.id) + '|' + String(encounter.visitId || encounter.id);
                        var localNonLabOrders = (encounter.orders || []).filter(function (order) {
                            var type = String(order.type || '').toLowerCase().trim();
                            return type !== 'laboratory' && type !== 'lab';
                        });
                        encounter.orders = localNonLabOrders.concat(ordersByEncounter.get(key) || []);
                    });
                });

                localStorage.setItem('hms_patients_v3', JSON.stringify(serverPatients));
                visits = loadVisitsFromStorage();
                renderTable();
            } catch (error) {
                console.error('[specimens] could not load shared patient orders:', error);
                window.lcToast('Could not refresh lab requests from the server. Showing this browser’s saved records.', 'warning');
            }
        }

        // v8.9.39: one honest stage per test, from resultStatus first.
        // A registered specimen is NOT "awaiting specimen" — it is
        // Ready to Type until a result is submitted for validation.
        function normalizeOrderStatus(status, order) {
            var value = String((order && (order.resultStatus || order.status)) || status || "").trim().toLowerCase();
            if (value === "cancelled" || value === "canceled" || value === "deleted") return "Cancelled";
            if (value === "rejected" || value === "specimen rejected") return "Rejected";
            if (value === "validated" || value === "completed" || value === "verified" || value === "delivered") return "Completed";
            if (value === "awaiting validation" || value === "preliminary" || value === "submitted") return "Awaiting Validation";
            var hasSpecimen = Boolean(order && (order.specimenId || order.specimenReceivedDate));
            if (value === "specimen received" || value === "sample received" || value === "received" ||
                value === "awaiting results" || value === "draft" || value === "in progress" ||
                value === "processing" || hasSpecimen) return "Ready to Type";
            return "Awaiting Specimen";
        }

        function ageFromDob(dob) { return window.lcAgeDisplay ? window.lcAgeDisplay(dob) : '—'; }

        function formatDateDisplay(dateString) {
            if (!dateString) return "N/A";
            var d = new Date(dateString + "T00:00:00");
            if (isNaN(d.getTime())) return dateString;
            var day = d.getDate();
            var month = d.toLocaleString("en-US", { month: "long" });
            var year = d.getFullYear();
            var suffix = "th";
            if (day % 10 === 1 && day !== 11) suffix = "st";
            else if (day % 10 === 2 && day !== 12) suffix = "nd";
            else if (day % 10 === 3 && day !== 13) suffix = "rd";
            return day + suffix + " " + month + ", " + year;
        }

        function esc(str) {
            return String(str || "")
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;");
        }

        document.getElementById("currentDate").textContent =
            new Date().toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });

        /* =========================================================
           RENDER TABLE
        ========================================================= */

        function renderTable() {
            visits = loadVisitsFromStorage();

            var searchInput = document.getElementById("searchInput");
            var q = (searchInput.value || "").toLowerCase().trim();
            var data = visits;

            if (q) {
                if (typeof Fuse !== 'undefined') {
                    try {
                        const fuse = new Fuse(visits, {
                            keys: ['name', 'patientId', 'visitId', 'doctor'],
                            threshold: 0.4
                        });
                        data = fuse.search(q).map(r => r.item);
                    } catch (e) {
                        data = visits.filter(function (v) {
                            return (v.name || '').toLowerCase().includes(q) ||
                                (v.patientId || '').toLowerCase().includes(q) ||
                                (v.visitId || '').toLowerCase().includes(q) ||
                                (v.doctor || '').toLowerCase().includes(q);
                        });
                    }
                } else {
                    data = visits.filter(function (v) {
                        return (v.name || '').toLowerCase().includes(q) ||
                            (v.patientId || '').toLowerCase().includes(q) ||
                            (v.visitId || '').toLowerCase().includes(q) ||
                            (v.doctor || '').toLowerCase().includes(q);
                    });
                }
            }

            var table = document.getElementById("patientTable");
            table.innerHTML = "";

            var totalLabOrders = 0;
            visits.forEach(function (v) { totalLabOrders += (v.tests || []).length; });

            window.__lcShownVisits = data;
            document.getElementById("debugInfo").textContent =
                "Patients: " + visits.length + " visits | Total lab orders: " + totalLabOrders + " | Showing: " + data.length + " (fuzzy search active)";

            if (data.length === 0) {
                table.innerHTML = '<tr><td colspan="11"><div class="empty">No laboratory requests found. New laboratory requests will appear here automatically.</div></td></tr>';
                updateSummary();
                return;
            }

                       data.forEach(function (visit) {
                var originalIndex = visits.indexOf(visit);
                var row = document.createElement("tr");
                row.setAttribute("data-visit-idx", originalIndex);
                row.setAttribute("data-patient-id", visit.patientId || "");
                row.setAttribute("data-visit-id", visit.visitId || "");
                if (isDeepLinkVisit(visit)) {
                    row.classList.add("lc-row-highlight");
                    row.style.background = "#FFF3D6";
                    row.style.outline = "2px solid #E8A33D";
                    row.style.outlineOffset = "-2px";
                }

                // Count DISTINCT specimen IDs on this visit and show them all
                var distinctSpecimenIds = [];
                (visit.tests || []).forEach(function (t) {
                    if (t.specimenId && distinctSpecimenIds.indexOf(t.specimenId) === -1) {
                        distinctSpecimenIds.push(t.specimenId);
                    }
                });

                var specimenIdDisplay;
                if (distinctSpecimenIds.length === 0) {
                    specimenIdDisplay = '<span style="color:#8A869C">—</span>';
                } else if (distinctSpecimenIds.length === 1) {
                    specimenIdDisplay = '<span class="visit-id">' + esc(distinctSpecimenIds[0]) + '</span>';
                } else {
                    specimenIdDisplay =
                        '<span class="visit-id">' + esc(distinctSpecimenIds[0]) + '</span>' +
                        '<div style="font-size:10px;color:#8A869C;margin-top:2px" title="' +
                            esc(distinctSpecimenIds.slice(1).join(', ')) + '">+' +
                            (distinctSpecimenIds.length - 1) + ' more</div>';
                }

                var visibleTests = visit.tests.slice(0, 4);
                var remaining = visit.tests.length - visibleTests.length;

                var testsHTML = "";
                visibleTests.forEach(function (test) {
                    var isReceived = test.status !== "Awaiting Specimen" && test.status !== "Cancelled";
                    testsHTML += '<span class="test-tag ' + (isReceived ? "received" : "") + '">' + esc(test.name) + '</span>';
                });
                if (remaining > 0) testsHTML += '<span class="more-tests">+' + remaining + ' more</span>';

                var priorityClass = "priority-normal";
                if (String(visit.priority).toLowerCase() === "urgent") priorityClass = "priority-urgent";
                if (String(visit.priority).toLowerCase() === "stat") priorityClass = "priority-stat";

                var hasAwaiting = visit.tests.some(function (t) { return t.status === "Awaiting Specimen"; });
                var registerBtnClass = hasAwaiting ? "register-btn has-awaiting" : "register-btn";
                var registerLabel = hasAwaiting ? '📥 Register' : '👁 View';
                var registerTitle = hasAwaiting
                    ? 'Register awaiting specimens for this visit'
                    : 'All specimens already received — view details';

                row.innerHTML =
                    '<td>' + specimenIdDisplay + '</td>' +
                    '<td><span class="lc-pid">' + esc(visit.patientId) + '</span></td>' +
                    '<td><div class="patient-name">' + esc(visit.name) + '</div></td>' +
                    '<td><span class="age">' + esc(visit.age) + '</span></td>' +
                    '<td>' + esc(visit.gender) + '</td>' +
                    '<td>' + esc(visit.doctor) + '</td>' +
                    '<td><span class="priority ' + priorityClass + '">' + esc(visit.priority) + '</span></td>' +
                    '<td><div class="tests">' + testsHTML + '</div></td>' +
                    '<td>' + getOverallStatus(visit.tests) + '</td>' +
                    '<td><div class="actions">' +
                    '<button class="action-btn ' + registerBtnClass + '" title="' + esc(registerTitle) + '" onclick="openRegister(' + originalIndex + ')">' + registerLabel + '</button>' +
                    '<button class="action-btn" onclick="enterResults(' + originalIndex + ')">Enter Results</button>' +
                    '<button class="action-btn" onclick="printLabelForVisit(' + originalIndex + ')" title="Print specimen label(s)">🏷️</button>' +
                    '</div></td>';
                ['','Specimen ID','Patient ID','Patient','Age','Gender','Doctor','Priority','Tests','Status','Action']
                    .forEach(function (label, i) { if (row.cells[i]) row.cells[i].dataset.label = label; });

                table.appendChild(row);
            });

            updateSummary();
            if (!deepLinkScrolled && (deepLinkVisitId || deepLinkPatientId)) {
                var hl = table.querySelector("tr.lc-row-highlight");
                if (hl) {
                    deepLinkScrolled = true;
                    setTimeout(function () { hl.scrollIntoView({ behavior: "smooth", block: "center" }); }, 60);
                }
            }
        }

        function getOverallStatus(tests) {
            var active = (tests || []).filter(function (t) { return t.status !== "Cancelled"; });
            if (!active.length) return '<span class="status status-awaiting"><span class="status-dot"></span>Awaiting Specimen</span>';
            var count = function (st) { return active.filter(function (t) { return t.status === st; }).length; };
            if (count("Completed") === active.length) return '<span class="status status-completed"><span class="status-dot"></span>Completed</span>';
            if (count("Awaiting Validation") > 0 && count("Awaiting Specimen") === 0 && count("Ready to Type") === 0)
                return '<span class="status status-progress"><span class="status-dot"></span>Awaiting Validation</span>';
            if (count("Ready to Type") > 0 && count("Awaiting Specimen") === 0)
                return '<span class="status status-progress"><span class="status-dot"></span>Specimen Registered — Ready to Type</span>';
            if (count("Awaiting Specimen") > 0 && (count("Ready to Type") > 0 || count("Awaiting Validation") > 0 || count("Completed") > 0))
                return '<span class="status status-progress"><span class="status-dot"></span>Partially Received</span>';
            if (count("Rejected") > 0 && count("Awaiting Specimen") === 0)
                return '<span class="status status-awaiting"><span class="status-dot"></span>Specimen Rejected</span>';
            return '<span class="status status-awaiting"><span class="status-dot"></span>Awaiting Specimen</span>';
        }

        function updateSummary() {
            // Cards always describe ALL live requests, never the
            // search-filtered rows. Visits and tests are labelled.
            var awaiting = 0, ready = 0, validation = 0, completed = 0;
            var specimenIds = {};
            visits.forEach(function (visit) {
                visit.tests.forEach(function (test) {
                    if (test.specimenId) specimenIds[test.specimenId] = true;
                    if (test.status === "Awaiting Specimen") awaiting++;
                    else if (test.status === "Ready to Type") ready++;
                    else if (test.status === "Awaiting Validation") validation++;
                    else if (test.status === "Completed") completed++;
                });
            });
            document.getElementById("totalVisits").textContent = visits.length;
            document.getElementById("awaitingCount").textContent = awaiting;
            var specEl = document.getElementById("specimensCount");
            if (specEl) specEl.textContent = Object.keys(specimenIds).length;
            document.getElementById("progressCount").textContent = ready;
            var valEl = document.getElementById("validationCount");
            if (valEl) valEl.textContent = validation;
            document.getElementById("completedCount").textContent = completed;
        }

        async function refreshCriticalCount() {
            try {
                if (!window.lcApiGetCriticalAlerts) return;
                var alerts = await window.lcApiGetCriticalAlerts();
                if (!Array.isArray(alerts)) return;
                var unacked = alerts.filter(function (a) {
                    return a.status !== 'acknowledged' && a.status !== 'prompted' && a.status !== 'superseded';
                });
                var el = document.getElementById('criticalCount');
                if (!el) return;
                el.textContent = unacked.length;
                if (unacked.length === 0) {
                    el.style.color = '#2B7A4B';
                } else {
                    el.style.color = '#B3261E';
                }
            } catch (e) {
                // silent — critical alerts are nice-to-have, not essential
            }
        }

        /* =========================================================
           SPECIMEN ID
        ========================================================= */

        /* Specimen IDs are server-issued: saveSpecimens() sends the
           first order of each container group with NO specimenId and
           uses the number the server returns for the whole group
           (labels print that returned number). */

        /* =========================================================
           OPEN REGISTER
        ========================================================= */

        function openRegister(index) {
            selectedVisitIndex = index;
            var visit = visits[index];

            if (!visit) {
                window.lcToast("Visit not found. Please refresh.", "error");
                return;
            }

            var modalBody = document.querySelector('#registerModal .modal-body');
            if (modalBody) {
                var loading = document.createElement('div');
                loading.className = 'lc-loading-overlay';
                loading.id = 'registerLoading';
                loading.innerHTML = '<div class="lc-loading-spinner"></div><div class="lc-loading-text">Loading specimen data...</div>';
                modalBody.style.position = 'relative';
                modalBody.appendChild(loading);
            }

            setTimeout(function () {
                try {
                    document.getElementById("modalPatientName").textContent = visit.name;
                    document.getElementById("modalPatientId").textContent = visit.patientId;
                    document.getElementById("modalVisitId").textContent = visit.visitId;
                    document.getElementById("modalAge").textContent = visit.age;
                    document.getElementById("modalGender").textContent = visit.gender;
                    document.getElementById("modalDoctor").textContent = visit.doctor;
                    document.getElementById("modalRequestDate").textContent = formatDateDisplay(visit.requestDate);
                    document.getElementById("modalSpecimenId").textContent = "Issued by the server on save";

                    renderSpecimenGroups(visit);
                    document.getElementById("registerModal").classList.add("active");
                } catch (e) {
                    console.error('Error opening register:', e);
                    window.lcToast('Error loading specimen data', 'error');
                } finally {
                    var loadingEl = document.getElementById('registerLoading');
                    if (loadingEl) loadingEl.remove();
                }
            }, 200);
        }

        /* =========================================================
           RENDER SPECIMEN GROUPS
        ========================================================= */

        function renderSpecimenGroups(visit) {
            var container = document.getElementById("modalSpecimenGroups");
            container.innerHTML = "";

            var awaitingTests = [];
            var receivedTests = [];

            visit.tests.forEach(function (test, index) {
                if (test.status === "Awaiting Specimen") awaitingTests.push({ test: test, index: index });
                else receivedTests.push({ test: test, index: index });
            });

            if (awaitingTests.length === 0 && receivedTests.length === 0) {
                container.innerHTML = '<div class="empty">No investigations found for this request.</div>';
                return;
            }

            var wrapper = document.createElement("div");
            wrapper.className = "specimen-groups";

            if (receivedTests.length > 0) {
                var infoGroup = document.createElement("div");
                infoGroup.className = "specimen-group";
                infoGroup.style.borderColor = "#9bc4a8";
                infoGroup.style.background = "#f6faf7";

                var infoTestsHTML = receivedTests.map(function (item) {
                    // Format the received timestamp (from the record, if present)
                    var receivedAtDisplay = '';
                    if (item.test.specimenReceivedDate) {
                        var iso = item.test.specimenReceivedDate +
                            'T' + (item.test.specimenReceivedTime || '00:00');
                        var dt = new Date(iso);
                        if (!isNaN(dt.getTime())) {
                            receivedAtDisplay = dt.toLocaleString('en-GB', {
                                day: '2-digit', month: 'short',
                                hour: '2-digit', minute: '2-digit'
                            });
                        }
                    }
                    var receivedByDisplay = item.test.receivedBy || '';

                    return '<div class="specimen-test-row disabled">' +
                        '<div><input type="checkbox" disabled checked style="opacity:0.5;"></div>' +
                        '<div>' +
                            '<div class="specimen-test-name">' + esc(item.test.name) + '</div>' +
                            '<div class="specimen-test-status received">' +
                                esc(item.test.specimenId || "Specimen Received") +
                            '</div>' +
                        '</div>' +
                        '<div class="specimen-test-status received" style="font-size:10px;line-height:1.4">' +
                            esc(item.test.status) +
                            (receivedAtDisplay
                                ? '<div style="font-size:9px;color:#5F5B75;font-weight:400">' +
                                    esc(receivedAtDisplay) +
                                  '</div>'
                                : '') +
                            (receivedByDisplay
                                ? '<div style="font-size:9px;color:#5F5B75;font-weight:400">' +
                                    'by ' + esc(receivedByDisplay) +
                                  '</div>'
                                : '') +
                        '</div>' +
                    '</div>';
                }).join("");

                infoGroup.innerHTML =
                    '<div class="specimen-group-header" style="background:#e6f0e8;">' +
                    '<div><div class="specimen-group-title">✓ Already Registered</div>' +
                    '<div class="specimen-group-subtitle">These tests already have specimens registered</div></div>' +
                    '<span class="specimen-group-badge" style="background:#9bc4a8;color:#1a4a2a;">' + receivedTests.length + ' registered</span>' +
                    '</div>' +
                    '<div class="specimen-tests">' + infoTestsHTML + '</div>';

                wrapper.appendChild(infoGroup);
            }

            if (awaitingTests.length === 0) {
                var emptyGroup = document.createElement("div");
                emptyGroup.className = "specimen-group";
                emptyGroup.innerHTML =
                    '<div class="specimen-group-header"><div>' +
                    '<div class="specimen-group-title">All specimens received</div>' +
                    '<div class="specimen-group-subtitle">No tests are awaiting specimen collection</div>' +
                    '</div></div>';
                wrapper.appendChild(emptyGroup);
                container.appendChild(wrapper);
                return;
            }

            var groups = {};
            awaitingTests.forEach(function (item) {
                var specInfo = getTestSpecimenInfo(item.test.name);
                var specimenType = normalizeSpecimen(specInfo.specimen || "Unknown");
                var container = specInfo.container || specimenDefaultContainer(specimenType) || "Other tube";
                if (!groups[container]) groups[container] = [];
                groups[container].push({
                    test: item.test,
                    index: item.index,
                    container: container,
                    specimenType: specimenType
                });
            });

            var now = new Date();
            var dateValue = now.toISOString().slice(0, 10);
            var timeValue = now.toTimeString().slice(0, 5);

            Object.keys(groups).forEach(function (specimenType) {
                var items = groups[specimenType];
                var defaultContainer = items[0].container || specimenDefaultContainer(specimenType);
                var group = document.createElement("div");
                group.className = "specimen-group";
                group.dataset.specimenType = specimenType;
                // No specimenId here: the server issues it on save.

                group.innerHTML =
                    '<div class="specimen-group-header">' +
                    '<div>' +
                    '<div class="specimen-group-title">' + esc(specimenType) +
                    ' <span style="font-weight:400;font-size:10px;color:#777;margin-left:8px;">number issued by the server on save</span></div>' +
                    '<div class="specimen-group-subtitle">' + items.length + ' investigation' + (items.length > 1 ? "s" : "") + ' can share one specimen — its permanent number is issued by the server when you save (IDs once issued are never reused)</div>' +
                    '</div>' +
                    '<span class="specimen-group-badge">SERVER-ISSUED ID</span>' +
                    '</div>' +

                    '<div class="specimen-tests">' +
                    items.map(function (item) {
                        return '<div class="specimen-test-row">' +
                            '<div><input type="checkbox" class="specimen-test-checkbox" data-test-index="' + item.index + '" checked></div>' +
                            '<div><div class="specimen-test-name">' + esc(item.test.name) + '</div></div>' +
                            '<div class="specimen-test-status awaiting">Awaiting Specimen</div>' +
                            '</div>';
                    }).join("") +
                    '</div>' +

                    '<div class="specimen-receipt">' +
                    '<div class="receipt-heading">' +
                    '<strong>Specimen Receipt Details</strong>' +
                    '<span class="receipt-note">These details apply to this ' + esc(specimenType) + ' specimen.</span>' +
                    '</div>' +
                    '<div class="receipt-form-grid">' +
                    '<div class="form-group"><label>SPECIMEN RECEIVED DATE <span class="required-mark">*</span></label>' +
                    '<input type="date" class="group-received-date" value="' + dateValue + '"></div>' +
                    '<div class="form-group"><label>SPECIMEN RECEIVED TIME <span class="required-mark">*</span></label>' +
                    '<input type="time" class="group-received-time" value="' + timeValue + '"></div>' +
                    '<div class="form-group" style="position:relative"><label>SPECIMEN TYPE <span class="required-mark">*</span></label>' +
                    '<input type="text" class="group-specimen-type" value="' + esc(specimenType) + '" placeholder="Type specimen type…" autocomplete="off" oninput="searchSpecimenTypes(this)">' +
                    '<div class="specimen-type-list autocomplete-list" style="display:none;position:absolute;z-index:20;background:#fff;border:1px solid #ddd;width:100%;max-height:160px;overflow:auto"></div></div>' +
                    '<div class="form-group" style="position:relative"><label>CONTAINER <span class="required-mark">*</span></label>' +
                    '<input type="text" class="group-container" value="' + esc(defaultContainer || "") + '" placeholder="Type container…" autocomplete="off" oninput="searchContainers(this)">' +
                    '<div class="container-type-list autocomplete-list" style="display:none;position:absolute;z-index:20;background:#fff;border:1px solid #ddd;width:100%;max-height:160px;overflow:auto"></div></div>' +
                    '<div class="form-group"><label>SPECIMEN CONDITION</label>' +
                    '<select class="group-condition">' +
                    '<option>Acceptable</option><option>Hemolyzed</option><option>Clotted</option>' +
                    '<option>Insufficient</option><option>Leaking</option><option>Mislabelled</option>' +
                    '<option>Wrong container</option><option>Other</option>' +
                    '</select></div>' +
                    '<div class="form-group"><label>RECEIVED BY</label>' +
                    '<input type="text" class="group-received-by" value="' + esc((window.lcCurrentUserName && window.lcCurrentUserName()) || 'Lab Scientist') + '" readonly></div>' +
                    '<div class="form-group"><label>RECEIVED FROM</label>' +
                    '<select class="group-received-from">' +
                    '<option>Patient</option><option>Ward</option><option>OPD</option>' +
                    '<option>Emergency</option><option>Other</option>' +
                    '</select></div>' +
                    '<div class="form-group"><label>REMARKS</label>' +
                    '<input type="text" class="group-remarks" placeholder="Optional specimen remarks"></div>' +
                    '</div>' +
                    '</div>';

                wrapper.appendChild(group);
            });

            container.appendChild(wrapper);
        }

        /* =========================================================
           SAVE SPECIMENS
        ========================================================= */

        async function saveSpecimens() {
            if (selectedVisitIndex === null) {
                window.lcToast("No visit selected.", "error");
                return;
            }

            var visit = visits[selectedVisitIndex];
            if (!visit) {
                window.lcToast("Visit not found.", "error");
                return;
            }
            // Ask the server (it applies Settings -> Payment rules, overrides and exceptions).
            try {
                if (window.lcApiFetch && window.lcGetToken && window.lcGetToken()) {
                    var payRes = await window.lcApiFetch('/billing/visits/payment-status', {
                        method: 'POST', body: JSON.stringify({ visitIds: [visit.encounterIdForStorage || visit.visitId] })
                    });
                    var payState = payRes && payRes[visit.encounterIdForStorage || visit.visitId];
                    if (payState && payState.ok === false) {
                        window.lcToast((payState.balance > 0
                            ? "Bill not fully paid (balance " + Number(payState.balance).toFixed(2) + ")."
                            : "No bill has been raised for this visit.") +
                            " Specimen cannot be registered until reception raises and collects the bill, or an administrator allows work.", "warning");
                        return;
                    }
                }
            } catch (payErr) { /* the server checks again on save */ }

            var modalBody = document.querySelector('#registerModal .modal-body');
            if (modalBody) {
                var loading = document.createElement('div');
                loading.className = 'lc-loading-overlay';
                loading.id = 'registerLoading';
                loading.innerHTML = '<div class="lc-loading-spinner"></div><div class="lc-loading-text">Loading specimen data...</div>';
                modalBody.style.position = 'relative';
                modalBody.appendChild(loading);
            }

            setTimeout(function () {
                try {
                    document.getElementById("modalPatientName").textContent = visit.name;
                    document.getElementById("modalPatientId").textContent = visit.patientId;
                    document.getElementById("modalVisitId").textContent = visit.visitId;
                    document.getElementById("modalAge").textContent = visit.age;
                    document.getElementById("modalGender").textContent = visit.gender;
                    document.getElementById("modalDoctor").textContent = visit.doctor;
                    document.getElementById("modalRequestDate").textContent = formatDateDisplay(visit.requestDate);
                    document.getElementById("modalSpecimenId").textContent = "Issued by the server on save";

                    renderSpecimenGroups(visit);
                    document.getElementById("registerModal").classList.add("active");
                } catch (e) {
                    console.error('Error opening register:', e);
                    window.lcToast('Error loading specimen data', 'error');
                } finally {
                    var loadingEl = document.getElementById('registerLoading');
                    if (loadingEl) loadingEl.remove();
                }
            }, 200);
        }

        /* =========================================================
           RENDER SPECIMEN GROUPS
        ========================================================= */

        function renderSpecimenGroups(visit) {
            var container = document.getElementById("modalSpecimenGroups");
            container.innerHTML = "";

            var awaitingTests = [];
            var receivedTests = [];

            visit.tests.forEach(function (test, index) {
                if (test.status === "Awaiting Specimen") awaitingTests.push({ test: test, index: index });
                else receivedTests.push({ test: test, index: index });
            });

            if (awaitingTests.length === 0 && receivedTests.length === 0) {
                container.innerHTML = '<div class="empty">No investigations found for this request.</div>';
                return;
            }

            var wrapper = document.createElement("div");
            wrapper.className = "specimen-groups";

            if (receivedTests.length > 0) {
                var infoGroup = document.createElement("div");
                infoGroup.className = "specimen-group";
                infoGroup.style.borderColor = "#9bc4a8";
                infoGroup.style.background = "#f6faf7";

                var infoTestsHTML = receivedTests.map(function (item) {
                    // Format the received timestamp (from the record, if present)
                    var receivedAtDisplay = '';
                    if (item.test.specimenReceivedDate) {
                        var iso = item.test.specimenReceivedDate +
                            'T' + (item.test.specimenReceivedTime || '00:00');
                        var dt = new Date(iso);
                        if (!isNaN(dt.getTime())) {
                            receivedAtDisplay = dt.toLocaleString('en-GB', {
                                day: '2-digit', month: 'short',
                                hour: '2-digit', minute: '2-digit'
                            });
                        }
                    }
                    var receivedByDisplay = item.test.receivedBy || '';

                    return '<div class="specimen-test-row disabled">' +
                        '<div><input type="checkbox" disabled checked style="opacity:0.5;"></div>' +
                        '<div>' +
                            '<div class="specimen-test-name">' + esc(item.test.name) + '</div>' +
                            '<div class="specimen-test-status received">' +
                                esc(item.test.specimenId || "Specimen Received") +
                            '</div>' +
                        '</div>' +
                        '<div class="specimen-test-status received" style="font-size:10px;line-height:1.4">' +
                            esc(item.test.status) +
                            (receivedAtDisplay
                                ? '<div style="font-size:9px;color:#5F5B75;font-weight:400">' +
                                    esc(receivedAtDisplay) +
                                  '</div>'
                                : '') +
                            (receivedByDisplay
                                ? '<div style="font-size:9px;color:#5F5B75;font-weight:400">' +
                                    'by ' + esc(receivedByDisplay) +
                                  '</div>'
                                : '') +
                        '</div>' +
                    '</div>';
                }).join("");

                infoGroup.innerHTML =
                    '<div class="specimen-group-header" style="background:#e6f0e8;">' +
                    '<div><div class="specimen-group-title">✓ Already Registered</div>' +
                    '<div class="specimen-group-subtitle">These tests already have specimens registered</div></div>' +
                    '<span class="specimen-group-badge" style="background:#9bc4a8;color:#1a4a2a;">' + receivedTests.length + ' registered</span>' +
                    '</div>' +
                    '<div class="specimen-tests">' + infoTestsHTML + '</div>';

                wrapper.appendChild(infoGroup);
            }

            if (awaitingTests.length === 0) {
                var emptyGroup = document.createElement("div");
                emptyGroup.className = "specimen-group";
                emptyGroup.innerHTML =
                    '<div class="specimen-group-header"><div>' +
                    '<div class="specimen-group-title">All specimens received</div>' +
                    '<div class="specimen-group-subtitle">No tests are awaiting specimen collection</div>' +
                    '</div></div>';
                wrapper.appendChild(emptyGroup);
                container.appendChild(wrapper);
                return;
            }

            var groups = {};
            awaitingTests.forEach(function (item) {
                var specInfo = getTestSpecimenInfo(item.test.name);
                var specimenType = normalizeSpecimen(specInfo.specimen || "Unknown");
                var container = specInfo.container || specimenDefaultContainer(specimenType) || "Other tube";
                if (!groups[container]) groups[container] = [];
                groups[container].push({
                    test: item.test,
                    index: item.index,
                    container: container,
                    specimenType: specimenType
                });
            });

            var now = new Date();
            var dateValue = now.toISOString().slice(0, 10);
            var timeValue = now.toTimeString().slice(0, 5);

            Object.keys(groups).forEach(function (specimenType) {
                var items = groups[specimenType];
                var defaultContainer = items[0].container || specimenDefaultContainer(specimenType);
                var group = document.createElement("div");
                group.className = "specimen-group";
                group.dataset.specimenType = specimenType;
                // No specimenId here: the server issues it on save.

                group.innerHTML =
                    '<div class="specimen-group-header">' +
                    '<div>' +
                    '<div class="specimen-group-title">' + esc(specimenType) +
                    ' <span style="font-weight:400;font-size:10px;color:#777;margin-left:8px;">number issued by the server on save</span></div>' +
                    '<div class="specimen-group-subtitle">' + items.length + ' investigation' + (items.length > 1 ? "s" : "") + ' can share one specimen — its permanent number is issued by the server when you save (IDs once issued are never reused)</div>' +
                    '</div>' +
                    '<span class="specimen-group-badge">SERVER-ISSUED ID</span>' +
                    '</div>' +

                    '<div class="specimen-tests">' +
                    items.map(function (item) {
                        return '<div class="specimen-test-row">' +
                            '<div><input type="checkbox" class="specimen-test-checkbox" data-test-index="' + item.index + '" checked></div>' +
                            '<div><div class="specimen-test-name">' + esc(item.test.name) + '</div></div>' +
                            '<div class="specimen-test-status awaiting">Awaiting Specimen</div>' +
                            '</div>';
                    }).join("") +
                    '</div>' +

                    '<div class="specimen-receipt">' +
                    '<div class="receipt-heading">' +
                    '<strong>Specimen Receipt Details</strong>' +
                    '<span class="receipt-note">These details apply to this ' + esc(specimenType) + ' specimen.</span>' +
                    '</div>' +
                    '<div class="receipt-form-grid">' +
                    '<div class="form-group"><label>SPECIMEN RECEIVED DATE <span class="required-mark">*</span></label>' +
                    '<input type="date" class="group-received-date" value="' + dateValue + '"></div>' +
                    '<div class="form-group"><label>SPECIMEN RECEIVED TIME <span class="required-mark">*</span></label>' +
                    '<input type="time" class="group-received-time" value="' + timeValue + '"></div>' +
                    '<div class="form-group" style="position:relative"><label>SPECIMEN TYPE <span class="required-mark">*</span></label>' +
                    '<input type="text" class="group-specimen-type" value="' + esc(specimenType) + '" placeholder="Type specimen type…" autocomplete="off" oninput="searchSpecimenTypes(this)">' +
                    '<div class="specimen-type-list autocomplete-list" style="display:none;position:absolute;z-index:20;background:#fff;border:1px solid #ddd;width:100%;max-height:160px;overflow:auto"></div></div>' +
                    '<div class="form-group" style="position:relative"><label>CONTAINER <span class="required-mark">*</span></label>' +
                    '<input type="text" class="group-container" value="' + esc(defaultContainer || "") + '" placeholder="Type container…" autocomplete="off" oninput="searchContainers(this)">' +
                    '<div class="container-type-list autocomplete-list" style="display:none;position:absolute;z-index:20;background:#fff;border:1px solid #ddd;width:100%;max-height:160px;overflow:auto"></div></div>' +
                    '<div class="form-group"><label>SPECIMEN CONDITION</label>' +
                    '<select class="group-condition">' +
                    '<option>Acceptable</option><option>Hemolyzed</option><option>Clotted</option>' +
                    '<option>Insufficient</option><option>Leaking</option><option>Mislabelled</option>' +
                    '<option>Wrong container</option><option>Other</option>' +
                    '</select></div>' +
                    '<div class="form-group"><label>RECEIVED BY</label>' +
                    '<input type="text" class="group-received-by" value="' + esc((window.lcCurrentUserName && window.lcCurrentUserName()) || 'Lab Scientist') + '" readonly></div>' +
                    '<div class="form-group"><label>RECEIVED FROM</label>' +
                    '<select class="group-received-from">' +
                    '<option>Patient</option><option>Ward</option><option>OPD</option>' +
                    '<option>Emergency</option><option>Other</option>' +
                    '</select></div>' +
                    '<div class="form-group"><label>REMARKS</label>' +
                    '<input type="text" class="group-remarks" placeholder="Optional specimen remarks"></div>' +
                    '</div>' +
                    '</div>';

                wrapper.appendChild(group);
            });

            container.appendChild(wrapper);
        }

        /* =========================================================
           SAVE SPECIMENS
        ========================================================= */

        async function saveSpecimens() {
            if (selectedVisitIndex === null) {
                window.lcToast("No visit selected.", "error");
                return;
            }

            var visit = visits[selectedVisitIndex];
            if (!visit) {
                window.lcToast("Visit not found.", "error");
                return;
            }
            var billed = 0, paid = Number(visit.amountPaid) || 0;
            (visit.billing || []).forEach(function (b) { billed += Number(b.amount) || 0; if (b.paid) paid += Number(b.amount) || 0; });
            var status = visit.paymentStatus || (billed > 0 && paid + 0.001 >= billed ? 'paid' : 'unpaid');
            if (billed > 0 && status !== 'paid') {
                window.lcToast("Reception has not collected the money. Specimen cannot be registered until the bill is paid.", "warning");
                return;
            }
            // v8.9.6: specimen numbers are issued by the server only.
            if (!window.lcApiRegisterOrderSpecimens || !window.lcGetToken || !window.lcGetToken()) {
                window.lcToast("Specimen numbers are issued by the server so they are never reused — sign in and try again. Nothing was registered.", "error");
                return;
            }

            var modalBody = document.querySelector('#registerModal .modal-body');
            if (modalBody) {
                var loading = document.createElement('div');
                loading.className = 'lc-loading-overlay';
                loading.id = 'saveLoading';
                loading.innerHTML = '<div class="lc-loading-spinner"></div><div class="lc-loading-text">Registering specimen — server issuing number...</div>';
                modalBody.style.position = 'relative';
                modalBody.appendChild(loading);
            }

            var issuedIds = [];
            var patientsRef = null;
            setTimeout(async function () {
                try {
                    var patients;
                    try {
                        patients = JSON.parse(localStorage.getItem("hms_patients_v3") || "[]");
                    } catch (error) {
                        window.lcToast("Unable to read patient records.", "error");
                        return;
                    }
                    patientsRef = patients;

                    var patient = patients.find(function (p) {
                        return String(p.id || p.patientId || "") === String(visit.patientIdForStorage || visit.patientId);
                    });
                    if (!patient) {
                        window.lcToast("Patient record could not be found.", "error");
                        return;
                    }

                    var encounter = (patient.encounters || []).find(function (enc) {
                        return String(enc.visitId || enc.id || "") === String(visit.encounterIdForStorage || visit.visitId);
                    });
                    if (!encounter) {
                        window.lcToast("Encounter could not be found.", "error");
                        return;
                    }
                    if (!encounter.orders) encounter.orders = [];

                    // Build one plan per container group WITHOUT
                    // mutating local orders or inventing a number.
                    var groups = document.querySelectorAll("#modalSpecimenGroups .specimen-group");
                    var plans = [];
                    for (var g = 0; g < groups.length; g++) {
                        var group = groups[g];
                        var titleEl = group.querySelector(".specimen-group-title");
                        if (titleEl && titleEl.textContent.toLowerCase().includes("already registered")) continue;
                        var selectedCheckboxes = group.querySelectorAll(".specimen-test-checkbox:checked");
                        if (selectedCheckboxes.length === 0) continue;

                        var typeInput = group.querySelector(".group-specimen-type");
                        var specimenType = (typeInput && typeInput.value.trim()) || group.dataset.specimenType || "Unknown";
                        rememberSpecimenType(specimenType);
                        var receivedDate = group.querySelector(".group-received-date").value;
                        var receivedTime = group.querySelector(".group-received-time").value;
                        var container = group.querySelector(".group-container").value.trim();
                        if (container) rememberContainer(container);
                        if (!receivedDate) { window.lcToast("Please enter the specimen received date for " + specimenType + ".", "error"); return; }
                        if (!receivedTime) { window.lcToast("Please enter the specimen received time for " + specimenType + ".", "error"); return; }
                        if (!container) { window.lcToast("Please select the container for " + specimenType + ".", "error"); return; }

                        var plan = {
                            specimenType: specimenType,
                            receivedDate: receivedDate,
                            receivedTime: receivedTime,
                            container: container,
                            condition: group.querySelector(".group-condition").value,
                            receivedBy: group.querySelector(".group-received-by").value,
                            receivedFrom: group.querySelector(".group-received-from").value,
                            remarks: group.querySelector(".group-remarks").value.trim(),
                            tests: [],
                            orders: []
                        };
                        selectedCheckboxes.forEach(function (checkbox) {
                            var selectedTest = visit.tests[Number(checkbox.dataset.testIndex)];
                            if (!selectedTest) return;
                            if (selectedTest.name && plan.tests.indexOf(selectedTest.name) === -1) {
                                plan.tests.push(selectedTest.name);
                            }
                            var orderIndex = selectedTest.orderIndex;
                            if (orderIndex === undefined || !encounter.orders[orderIndex]) {
                                orderIndex = encounter.orders.findIndex(function (order) {
                                    var orderName = order.item || order.test || order.name || "";
                                    return String(orderName).toLowerCase() === String(selectedTest.name).toLowerCase();
                                });
                            }
                            if (orderIndex < 0 || !encounter.orders[orderIndex]) return;
                            var order = encounter.orders[orderIndex];
                            if (normalizeOrderStatus(order.status, order) !== "Awaiting Specimen") return;
                            if (plan.orders.indexOf(order) === -1) plan.orders.push(order);
                        });
                        if (plan.orders.length) plans.push(plan);
                    }

                    if (!plans.length) {
                        window.lcToast("No investigation was registered. Please select at least one awaiting specimen.", "warning");
                        return;
                    }
                    if (plans.some(function (plan) {
                        return plan.orders.some(function (order) { return !order.id; });
                    })) {
                        throw new Error('A lab request is missing its server order ID. Refresh Sample Registration and try again.');
                    }

                    function payloadFor(plan, order, specimenId) {
                        var payload = JSON.parse(JSON.stringify(order));
                        payload.status = "Specimen Received";
                        payload.specimenType = plan.specimenType;
                        payload.specimenReceivedDate = plan.receivedDate;
                        payload.specimenReceivedTime = plan.receivedTime;
                        payload.container = plan.container;
                        payload.specimenCondition = plan.condition;
                        payload.receivedFrom = plan.receivedFrom;
                        payload.receivedBy = plan.receivedBy;
                        payload.remarks = plan.remarks;
                        payload.specimenBarcode = {
                            tests: plan.tests.slice(),
                            container: plan.container,
                            specimenType: plan.specimenType,
                            generatedAt: new Date().toISOString(),
                            generatedBy: plan.receivedBy,
                            labelPrinted: false,
                            labelPrintedAt: null,
                            labelPrintedBy: null
                        };
                        if (specimenId) {
                            // The number the server just issued for
                            // this group/visit — shared by its tests.
                            payload.specimenId = specimenId;
                            payload.specimenBarcode.specimenId = specimenId;
                            payload.specimenIds = [{
                                id: specimenId, type: plan.specimenType,
                                container: plan.container,
                                receivedAt: plan.receivedDate + "T" + plan.receivedTime,
                                condition: plan.condition,
                                receivedFrom: plan.receivedFrom,
                                receivedBy: plan.receivedBy,
                                remarks: plan.remarks
                            }];
                        } else {
                            // Omit the ID: the server allocates the
                            // next permanent specimen number.
                            delete payload.specimenId;
                            payload.specimenIds = [];
                        }
                        return payload;
                    }

                    var registeredCount = 0;
                    var visitKey = visit.encounterIdForStorage || visit.visitId;
                    for (var pi = 0; pi < plans.length; pi++) {
                        var plan2 = plans[pi];
                        // First order of the group goes with NO
                        // specimenId; the server issues the number.
                        var firstRes = await window.lcApiRegisterOrderSpecimens(
                            visitKey, [payloadFor(plan2, plan2.orders[0], null)]);
                        var issued = firstRes && (firstRes.specimens || []).filter(function (x) {
                            return x.orderId === plan2.orders[0].id;
                        })[0] || (firstRes && firstRes.specimens && firstRes.specimens[0]);
                        var specimenId = issued && issued.specimenId;
                        if (!specimenId) {
                            throw new Error('The server did not issue a specimen number. Nothing was labelled — refresh and try again.');
                        }
                        // Remaining tests in this container share the
                        // server-issued number for this visit.
                        if (plan2.orders.length > 1) {
                            var restRes = await window.lcApiRegisterOrderSpecimens(
                                visitKey,
                                plan2.orders.slice(1).map(function (order) {
                                    return payloadFor(plan2, order, specimenId);
                                }));
                            var mismatch = (restRes && restRes.specimens || []).some(function (x) {
                                return x.specimenId !== specimenId;
                            });
                            if (mismatch) {
                                throw new Error('The server returned a different specimen number for this container. Refresh before printing any label.');
                            }
                        }
                        issuedIds.push(specimenId);

                        // Server confirmed: now update local orders
                        // with the RETURNED number (labels print it).
                        plan2.orders.forEach(function (order) {
                            order.status = "Specimen Received";
                            order.specimenId = specimenId;
                            order.specimenType = plan2.specimenType;
                            order.specimenReceivedDate = plan2.receivedDate;
                            order.specimenReceivedTime = plan2.receivedTime;
                            order.container = plan2.container;
                            order.specimenCondition = plan2.condition;
                            order.receivedFrom = plan2.receivedFrom;
                            order.receivedBy = plan2.receivedBy;
                            order.remarks = plan2.remarks;
                            order.specimenBarcode = {
                                specimenId: specimenId,
                                tests: plan2.tests.slice(),
                                container: plan2.container,
                                specimenType: plan2.specimenType,
                                generatedAt: new Date().toISOString(),
                                generatedBy: plan2.receivedBy,
                                labelPrinted: false,
                                labelPrintedAt: null,
                                labelPrintedBy: null
                            };
                            if (!Array.isArray(order.specimenIds)) order.specimenIds = [];
                            if (!order.specimenIds.some(function (x) { return x.id === specimenId; })) {
                                order.specimenIds.push({
                                    id: specimenId, type: plan2.specimenType,
                                    container: plan2.container,
                                    receivedAt: plan2.receivedDate + "T" + plan2.receivedTime,
                                    condition: plan2.condition,
                                    receivedFrom: plan2.receivedFrom,
                                    receivedBy: plan2.receivedBy,
                                    remarks: plan2.remarks
                                });
                            }
                            registeredCount++;
                        });

                        // One registry record per container, carrying
                        // the server-issued number for label printing.
                        if (plan2.tests.length && window.lcSpecimenRegister) {
                            window.lcSpecimenRegister({
                                specimenId: specimenId,
                                patientId: patient.id,
                                patientName: patient.fullName,
                                visitId: encounter.visitId,
                                tests: plan2.tests,
                                container: plan2.container,
                                specimenType: plan2.specimenType,
                                priority: (encounter.priority || 'Routine'),
                                receivedAt: plan2.receivedDate + "T" + (plan2.receivedTime || "00:00"),
                                receivedBy: plan2.receivedBy
                            });
                        }
                        if (plan2.tests.length && window.lcAudit) {
                            window.lcAudit('specimen.received', {
                                entity: 'specimen',
                                entityId: specimenId,
                                patientId: patient.id,
                                patientName: patient.fullName,
                                visitId: encounter.visitId,
                                specimenId: specimenId,
                                panel: plan2.tests.join(', '),
                                note: plan2.specimenType + ' · ' + plan2.container
                            });
                        }
                    }

                    try {
                        localStorage.setItem("hms_patients_v3", JSON.stringify(patients));
                    } catch (error) {
                        window.lcToast("Specimen was registered on the server but could not be saved locally. Refresh to reload.", "warning");
                    }

                    var modalSpecimenId = document.getElementById("modalSpecimenId");
                    if (modalSpecimenId) modalSpecimenId.textContent = issuedIds.join(", ");
                    window.lcToast(registeredCount + " investigation(s) registered. Specimen ID issued by the server: " +
                        issuedIds.join(", ") + " — print the label with that number.", "success");
                    closeModal("registerModal");
                    visits = loadVisitsFromStorage();
                    renderTable();
                } catch (e) {
                    var plain = window.lcReservedIdMessage && window.lcReservedIdMessage(e);
                    if (!plain) console.error('Save error:', e);
                    if (issuedIds.length && patientsRef) {
                        // Earlier container(s) already registered on
                        // the server: keep local copy in step.
                        try { localStorage.setItem("hms_patients_v3", JSON.stringify(patientsRef)); } catch (err) {}
                        visits = loadVisitsFromStorage();
                        renderTable();
                    }
                    window.lcToast((plain || ('Specimen not saved: ' + ((e && e.message) || 'Error saving specimens'))) +
                        (issuedIds.length
                            ? ' Already registered and kept: ' + issuedIds.join(", ") + '.'
                            : ''), 'error');
                } finally {
                    var loadingEl = document.getElementById('saveLoading');
                    if (loadingEl) loadingEl.remove();
                }
            }, 100);
        }

        /* =========================================================
           ENTER RESULTS
        ========================================================= */

        function enterResults(index) {
            var visit = visits[index];
            if (!visit) return;
            window.lcToast("Result Entry for " + visit.name + " (" + visit.visitId + ") - Redirecting...", "info");
            setTimeout(function () {
                window.location.href = "result-entry.html?patient=" + encodeURIComponent(visit.patientId) + "&visit=" + encodeURIComponent(visit.visitId);
            }, 300);
        }

        /* =========================================================
           EXPORT
        ========================================================= */

        function exportSpecimenList(event) {
            const shown = Array.isArray(window.__lcShownVisits) ? window.__lcShownVisits : visits;
            const data = shown.map(v => ({
                'Specimen ID': v.tests && v.tests.length > 0 && v.tests[0].specimenId ? v.tests[0].specimenId : '—',
                'Patient': v.name,
                'Patient ID': v.patientId,
                'Visit ID': v.visitId,
                'Doctor': v.doctor,
                'Tests': (v.tests || []).map(t => t.name).join(', '),
                'Status': getOverallStatus(v.tests).replace(/<[^>]*>/g, '').trim() || '—',
                'Received': v.tests && v.tests.length > 0 && v.tests[0].specimenReceivedDate ? v.tests[0].specimenReceivedDate : '—'
            }));

            if (!data.length) {
                window.lcToast('No specimens to export', 'warning');
                return;
            }

            window.lcExportMenu(event, function () {
                return { title: 'Specimen List', sheetName: 'Specimens',
                    filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Specimens_' + new Date().toISOString().slice(0, 10),
                    rows: data };
            });
        }

        /* =========================================================
           MODAL HELPERS
        ========================================================= */

        function closeModal(id) {
            var modal = document.getElementById(id);
            if (modal) modal.classList.remove("active");
        }

        function clearSearch() {
            document.getElementById('searchInput').value = '';
            renderTable();
        }

        document.querySelectorAll(".modal-overlay").forEach(function (modal) {
            modal.addEventListener("click", function (event) {
                if (event.target === modal) modal.classList.remove("active");
            });
        });

        document.addEventListener("keydown", function (e) {
            if (e.key === "Escape") closeModal("registerModal");
        });

        /* =========================================================
           SPECIMEN REJECTION
        ========================================================= */

        function rejectSpecimen(visitIndex) {
            var visit = visits[visitIndex];
            if (!visit) return;
            function applyReason(reason) {
            if (!reason || !reason.trim()) {
                window.lcToast('Rejection cancelled', 'info');
                return;
            }
            reason = reason.trim();

            var patients;
            try { patients = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]'); }
            catch (e) { window.lcToast('Unable to read patient records', 'error'); return; }

            var patient = patients.find(function (p) {
                return String(p.id || p.patientId || '') === String(visit.patientIdForStorage || visit.patientId);
            });
            if (!patient) { window.lcToast('Patient not found', 'error'); return; }

            var encounter = (patient.encounters || []).find(function (enc) {
                return String(enc.visitId || enc.id || '') === String(visit.encounterIdForStorage || visit.visitId);
            });
            if (!encounter) { window.lcToast('Encounter not found', 'error'); return; }

            var count = 0;
            (encounter.orders || []).forEach(function (order) {
                if (order.type !== 'Laboratory') return;
                var st = String(order.status || '').toLowerCase();
                if (st.indexOf('valid') >= 0 || st.indexOf('prelim') >= 0 || st.indexOf('completed') >= 0) return;
                order.status = 'Specimen Rejected';
                order.rejectionReason = reason;
                order.rejectedAt = new Date().toISOString();
                order.rejectedBy = (window.lcCurrentUserName && window.lcCurrentUserName()) || 'Lab Scientist';
                if (!Array.isArray(order.auditTrail)) order.auditTrail = [];
                order.auditTrail.push({
                    event: 'Specimen rejected',
                    by: order.rejectedBy,
                    at: order.rejectedAt,
                    note: reason
                });
                count++;
            });

            if (!count) {
                window.lcToast('No eligible orders to reject on this visit', 'warning');
                return;
            }

            try { localStorage.setItem('hms_patients_v3', JSON.stringify(patients)); }
            catch (e) { window.lcToast('Could not save rejection', 'error'); return; }

            if (window.lcAudit) {
                window.lcAudit('specimen.rejected', {
                    entity: 'visit',
                    entityId: visit.visitId,
                    patientId: visit.patientId,
                    patientName: visit.name,
                    visitId: visit.visitId,
                    note: reason
                });
            }

            window.lcToast(count + ' order(s) marked Specimen Rejected', 'success');
            visits = loadVisitsFromStorage();
            renderTable();
            }
            if (window.lcPrompt) window.lcPrompt('Rejection reason (e.g. Hemolyzed, Insufficient, Clotted, Mislabelled)', applyReason);
            else applyReason('');
        }

        /* =========================================================
           LABEL PRINTING → redirect to Label Designer
        ========================================================= */

        function printSpecimenIds(ids, patientName, patientId, visitId) {
            if (!ids || !ids.length) {
                window.lcToast('No specimen IDs to print', 'warning');
                return;
            }
            try { sessionStorage.setItem('labcore_label_preselect', JSON.stringify(ids)); } catch (e) {}
            var url = 'label-designer.html';
            if (patientId) url += '?patient=' + encodeURIComponent(patientId);
            if (visitId) url += (patientId ? '&' : '?') + 'visit=' + encodeURIComponent(visitId);
            window.location.href = url;
        }

        function printLabelForVisit(visitIndex) {
            var v = visits[visitIndex];
            if (!v) return;
            var ids = [];
            (v.tests || []).forEach(function (t) {
                if (t.specimenId && ids.indexOf(t.specimenId) === -1) ids.push(t.specimenId);
            });
            if (!ids.length) {
                window.lcToast('No specimen ID on this row — register specimen first', 'warning');
                return;
            }
              printSpecimenIds(
    ids,
    v.name || '',
    v.patientIdForStorage || v.patientId,
    v.encounterIdForStorage || v.visitId
  );
        }

        /* =========================================================
           ENHANCE TABLE: checkboxes + Reject + Print label per row
        ========================================================= */

        (function enhanceReceptionTableUI() {
            var _origRenderTable = window.renderTable;
            if (typeof _origRenderTable !== 'function') return;

            window.renderTable = function () {
                _origRenderTable.apply(this, arguments);

                var table = document.querySelector('.table-wrapper table') || document.querySelector('.table-card table');
                if (!table) return;

                // Header checkbox column
                var theadRow = table.querySelector('thead tr');
                if (theadRow && !theadRow.querySelector('.batch-th')) {
                    var th = document.createElement('th');
                    th.className = 'batch-th';
                    th.innerHTML = '<input type="checkbox" id="batchCheckAll" title="Select all">';
                    theadRow.insertBefore(th, theadRow.firstChild);
                    var allBox = document.getElementById('batchCheckAll');
                    if (allBox) {
                        allBox.addEventListener('change', function () {
                            var on = allBox.checked;
                            document.querySelectorAll('.batch-visit-check').forEach(function (c) { c.checked = on; });
                        });
                    }
                }

                              var bodyRows = table.querySelectorAll('tbody tr');
                bodyRows.forEach(function (tr) {
                    if (tr.querySelector('.empty')) return;

                    // Use the stamped visit index (correct even when filtered)
                    var realIdx = Number(tr.getAttribute('data-visit-idx'));
                    if (isNaN(realIdx)) return;

                    if (!tr.querySelector('.batch-visit-check')) {
                        var td = document.createElement('td');
                        td.innerHTML = '<input type="checkbox" class="batch-visit-check" data-index="' + realIdx + '">';
                        tr.insertBefore(td, tr.firstChild);
                    }

                    var actions = tr.querySelector('.actions');
                    if (actions && !actions.querySelector('.reject-btn')) {
                        var rb = document.createElement('button');
                        rb.type = 'button';
                        rb.className = 'action-btn reject-btn';
                        rb.textContent = 'Reject';
                        rb.style.color = '#B3261E';
                        rb.onclick = function (ev) { ev.stopPropagation(); rejectSpecimen(realIdx); };
                        actions.appendChild(rb);
                    }
                    
                });
            };
        })();

        /* =========================================================
           INIT
        ========================================================= */
        /* --------------------------------------------------
           Pull fresh specimens from the server on page load
        -------------------------------------------------- */
        (async function refreshSpecimensFromServer() {
            if (!window.lcApiGetSpecimens || !window.lcGetToken || !window.lcGetToken()) return;
            try {
                var serverSpecimens = await window.lcApiGetSpecimens();
                if (!Array.isArray(serverSpecimens)) return;

                var localRegistry = [];
                try { localRegistry = JSON.parse(localStorage.getItem('labcore_specimens') || '[]'); } catch (e) {}

                var byId = {};
                serverSpecimens.forEach(function (s) { byId[s.specimenId] = s; });
                localRegistry.forEach(function (s) { if (!byId[s.specimenId]) byId[s.specimenId] = s; });

                localStorage.setItem('labcore_specimens', JSON.stringify(Object.values(byId)));
                console.log('[specimens] refreshed from server:', serverSpecimens.length, 'records');

                if (typeof renderTable === 'function') {
                    try { renderTable(); } catch (e) {}
                }
            } catch (e) {
                console.warn('[specimens] could not load from server:', e.message);
            }
        })();
        renderTable();
        refreshPatientsFromServer();
        refreshCriticalCount();
        // v8.9.39 live: re-fetch from the SERVER every 20s and on
        // return to the tab (previously only re-rendered stale
        // browser storage, so other sessions' work never appeared).
        function liveRefresh() {
            var modal = document.getElementById("registerModal");
            if (modal && modal.classList.contains("active")) return;
            if (document.hidden) return;
            refreshPatientsFromServer();
            refreshCriticalCount();
        }
        setInterval(liveRefresh, 20000);
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden) liveRefresh();
        });
        window.addEventListener("focus", liveRefresh);

                /* =========================================================
           BARCODE SCAN MODE
           User scans a specimen ID → we find it in the specimen
           registry → highlight / open the corresponding visit row.
        ========================================================= */
        function openScanMode() {
            if (typeof window.lcScanStart !== 'function') {
                window.lcToast('Scan module not loaded', 'error');
                return;
            }
            window.lcScanStart({
                title: 'Scan specimen label',
                hint: 'The specimen is looked up and its visit row is highlighted.',
                onScan: function (code) {
                    handleScannedSpecimen(code);
                }
            });
        }

        function handleScannedSpecimen(code) {
            var clean = String(code || '').trim();
            if (!clean) return;

            // Try to find the specimen in the registry first
            var specimens = (window.lcSpecimenAll && window.lcSpecimenAll()) || [];
            var hit = specimens.find(function (s) { return s.specimenId === clean; });

            if (!hit) {
                // Fallback: maybe they scanned a visit ID or patient ID
                var foundVisitIdx = visits.findIndex(function (v) {
                    return v.visitId === clean || v.patientId === clean ||
                           (v.tests || []).some(function (t) { return t.specimenId === clean; });
                });
                if (foundVisitIdx < 0) {
                    window.lcToast('No specimen, visit, or patient matches "' + clean + '"', 'warning');
                    return;
                }
                highlightVisitRow(foundVisitIdx);
                window.lcToast('Matched visit ' + visits[foundVisitIdx].visitId, 'success');
                return;
            }

            // Find the visit that contains this specimen ID
            var visitIdx = visits.findIndex(function (v) {
                return (v.tests || []).some(function (t) { return t.specimenId === clean; });
            });
            if (visitIdx < 0) {
                window.lcToast('Specimen ' + clean + ' is not attached to any visit yet', 'warning');
                return;
            }
            highlightVisitRow(visitIdx);
            window.lcToast('Specimen ' + clean + ' → visit ' + visits[visitIdx].visitId, 'success');
        }

        function highlightVisitRow(visitIdx) {
            // Scroll the row into view and flash it
            var tbody = document.getElementById('patientTable');
            if (!tbody) return;
            var rows = tbody.querySelectorAll('tr');
            if (visitIdx < 0 || visitIdx >= rows.length) return;
            var row = rows[visitIdx];
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            row.style.transition = 'background 0.4s ease';
            row.style.background = '#fff3df';
            setTimeout(function () { row.style.background = ''; }, 2200);
        }

        console.log('🧪 LabCore Sample Registration loaded — barcodes handled by Label Designer');
    