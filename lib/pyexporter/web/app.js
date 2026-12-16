/* -*- coding: utf-8 -*-
 * PyExporter Frontend (WebView2 + pyRevit)
 * 3 Pestañas: 1. Selección | 2. Formato (PDF, DWG/DXF, Imagen) | 3. Exportar
 */

(function () {
    "use strict";

    // =========================================================================
    // 1. STATE
    // =========================================================================
    const SYSTEM_TOKENS = [
        { value: "<Date:YYYY-MM-DD>", label: "Fecha (YYYY-MM-DD)" },
        { value: "<Date:YYYYMMDD>", label: "Fecha compacta (YYYYMMDD)" },
        { value: "<Date:DD-MM-YYYY>", label: "Fecha (DD-MM-YYYY)" },
        { value: "<Time:HHmm>", label: "Hora (HHmm)" },
        { value: "<PaperSize>", label: "Tamaño de Papel (A0..A4)" },
        { value: "<Orientation>", label: "Orientación (Landscape/Portrait)" },
        { value: "<Kind>", label: "Tipo (Plano/Vista)" }
    ];

    const BASE_COLUMNS = [
        { key: "kind", label: "Tipo", width: "74px", type: "base" },
        { key: "number", label: "Número / Tipo", width: "120px", type: "base" },
        { key: "name", label: "Nombre", width: "220px", type: "base" },
        { key: "discipline", label: "Disciplina", width: "125px", type: "base" },
        { key: "revision", label: "Revisión", width: "86px", type: "base" },
        { key: "paper_label", label: "Tamaño Papel", width: "150px", type: "base" },
        { key: "orientation", label: "Orientación", width: "105px", type: "base" },
        { key: "custom_name", label: "Nombre Personalizado", width: "260px", type: "computed" }
    ];

    const appState = {
        docTitle: "",
        revitVersion: "",
        defaultExportDir: "",
        items: [],
        projectInfo: {},
        elementParams: [],
        projectParams: [],
        suggestedParams: { sheet: [], view: [], project: [] },
        revitSets: [],
        dwgSetups: [],
        presetsStore: {
            selection_sets: [],
            naming_presets: [],
            export_profiles: [],
            recent_paths: []
        },

        // Tab 1 State
        activeTab: "selection",
        viewMode: "sheet", // "sheet" | "view" | "both"
        includePlaceholders: false,
        onlyChecked: false,
        checkedIds: new Set(),
        lastClickedId: null,
        extraColumns: [], // list of parameter names added by user
        colTextFilters: {}, // colKey -> string
        colValueFilters: {}, // colKey -> Set of selected exact strings (if active)
        sortCol: "number",
        sortAsc: true,
        activePopoverCol: null,

        namingTokens: [
            { source: "element", param: "Sheet Number", prefix: "", suffix: "", separator: "-", fallback: "" },
            { source: "element", param: "Sheet Name", prefix: "", suffix: "", separator: "", fallback: "" }
        ],
        dragTokenIdx: null,

        // Tab 3 State
        manifestTasks: [],
        reportRows: [],
        selectedTaskIdx: -1,
        isExporting: false,
        thumbnailCache: {}, // element_id -> data_uri
        hasAutoCadConsole: false
    };

    // =========================================================================
    // 2. BRIDGE COMMUNICATION
    // =========================================================================
    function postToRevit(action, payload) {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage({
                action: action,
                payload: payload || {}
            });
        } else {
            handleStandaloneFallback(action, payload || {});
        }
    }

    function initBridgeListener() {
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.addEventListener("message", function (event) {
                let msg = event.data;
                if (typeof msg === "string") {
                    try { msg = JSON.parse(msg); } catch (e) { return; }
                }
                if (!msg || !msg.action) return;
                handleRevitMessage(msg.action, msg.payload || {});
            });
            postToRevit("bridge_ready", {});
        } else {
            loadMockDataForStandaloneTest();
        }
    }

    function handleRevitMessage(action, payload) {
        if (action === "init_data" || action === "data_refreshed") {
            loadModelData(payload);
            if (action === "data_refreshed") {
                showToast("Datos actualizados desde Revit.", "success");
            }
        } else if (action === "sets_updated") {
            appState.revitSets = payload.revit_sets || [];
            if (payload.presets_store) appState.presetsStore = payload.presets_store;
            renderSetsDropdown(payload.active_set_source, payload.active_set_name);
        } else if (action === "store_updated") {
            if (payload.presets_store) appState.presetsStore = payload.presets_store;
            renderPresetsDropdowns();
        } else if (action === "json_imported") {
            applyImportedConfig(payload.data || {});
        } else if (action === "folder_selected") {
            if (payload.presets_store) {
                appState.presetsStore = payload.presets_store;
                renderPresetsDropdowns();
            }
            if (payload.path) {
                document.getElementById("txtOutputDir").value = payload.path;
                requestManifestBuild();
            }
        } else if (action === "manifest_built") {
            applyBuiltManifest(payload);
        } else if (action === "preview_thumbnail_ready") {
            document.getElementById("previewLoader").classList.add("hidden");
            const elId = payload.element_id;
            if (payload.data_uri) {
                appState.thumbnailCache[elId] = payload.data_uri;
                displayThumbnailOrCanvas(elId, true);
            } else {
                showToast("No se pudo generar miniatura: " + (payload.error || "Error desconocido"), "warn");
            }
        } else if (action === "export_progress") {
            updateProgressUI(payload.percent || 0,
                "Exportando " + payload.current + " de " + payload.total + " [" + payload.format + "]: " + payload.current_file);
        } else if (action === "export_completed") {
            onExportCompleted(payload);
        } else if (action === "export_failed") {
            appState.isExporting = false;
            document.getElementById("btnRunExport").disabled = false;
            updateProgressUI(0, "Error durante exportación: " + (payload.error || ""));
        } else if (action === "toast") {
            showToast(payload.message || "", payload.type || "info");
        }
    }

    function loadModelData(data) {
        appState.docTitle = data.doc_title || "Modelo Revit";
        appState.revitVersion = data.revit_version || "2022+";
        appState.defaultExportDir = data.default_export_dir || "";
        appState.items = data.items || [];
        appState.projectInfo = data.project_info || {};
        appState.elementParams = data.element_params || [];
        appState.projectParams = data.project_params || [];
        appState.suggestedParams = data.suggested_params || { sheet: [], view: [], project: [] };
        appState.revitSets = data.revit_sets || [];
        appState.dwgSetups = data.dwg_setups || [];
        appState.hasAutoCadConsole = !!data.autocad_console_detected;
        if (data.presets_store) appState.presetsStore = data.presets_store;

        updateCadLayoutInfoBox();

        document.getElementById("lblModelInfo").textContent =
            appState.docTitle + "  •  Revit " + appState.revitVersion + "  •  " + appState.items.length + " elementos";

        const recentPaths = (appState.presetsStore && appState.presetsStore.recent_paths) || [];
        const lastSavedDir = data.last_export_dir || (recentPaths.length ? recentPaths[0] : "");
        const outInput = document.getElementById("txtOutputDir");
        if (!outInput.value) {
            outInput.value = lastSavedDir || appState.defaultExportDir;
        }

        // Mantener checks válidos tras recarga
        const validIds = new Set(appState.items.map(it => it.id));
        appState.checkedIds = new Set([...appState.checkedIds].filter(id => validIds.has(id)));

        populateDynamicDropdowns();
        renderSetsDropdown();
        renderPresetsDropdowns();
        renderTokenParamSelector();
        renderNamingTokens();
        renderColumnsMenu();
        renderSelectionHeader();
        renderSelectionRows();
        updateAllKpis();
    }

    // =========================================================================
    // 3. CUSTOM NAMING ENGINE (MIRROR PYTHON naming_engine.py)
    // =========================================================================
    function sanitizeFilenameJS(name) {
        let text = String(name || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
        text = text.replace(/\s+/g, " ").trim().replace(/[. ]+$/g, "");
        if (!text) return "Sin_Nombre";
        if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(text)) {
            text = "_" + text;
        }
        return text.length > 180 ? text.slice(0, 180).replace(/[. ]+$/g, "") : text;
    }

    function lookupCI(dict, key) {
        if (!dict || !key) return "";
        if (Object.prototype.hasOwnProperty.call(dict, key) && dict[key] !== undefined && dict[key] !== null) {
            return String(dict[key]).trim();
        }
        const low = key.toLowerCase();
        for (const k of Object.keys(dict)) {
            if (k.toLowerCase() === low && dict[k]) {
                return String(dict[k]).trim();
            }
        }
        return "";
    }

    function resolveTokenJS(token, item) {
        const src = (token.source || "element").toLowerCase();
        const param = String(token.param || "");
        const fallback = String(token.fallback || "");
        let raw = "";

        if (src === "text") {
            raw = param;
        } else if (src === "project") {
            raw = lookupCI(appState.projectInfo, param);
        } else if (src === "system") {
            const now = new Date();
            const pad = n => String(n).padStart(2, "0");
            const yyyy = now.getFullYear();
            const mm = pad(now.getMonth() + 1);
            const dd = pad(now.getDate());
            const hh = pad(now.getHours());
            const mi = pad(now.getMinutes());
            const up = param.trim().toUpperCase();
            if (up === "<DATE:YYYY-MM-DD>" || up === "DATE") raw = `${yyyy}-${mm}-${dd}`;
            else if (up === "<DATE:YYYYMMDD>") raw = `${yyyy}${mm}${dd}`;
            else if (up === "<DATE:DD-MM-YYYY>") raw = `${dd}-${mm}-${yyyy}`;
            else if (up === "<TIME:HHMM>" || up === "TIME") raw = `${hh}${mi}`;
            else if (up === "<PAPERSIZE>") raw = item.paper_size || "";
            else if (up === "<ORIENTATION>") raw = item.orientation || "";
            else if (up === "<KIND>") raw = item.kind === "sheet" ? "Plano" : "Vista";
        } else {
            raw = lookupCI(item.params, param);
            if (!raw) {
                const low = param.toLowerCase();
                if (low === "sheet number" || low === "número") raw = item.number || "";
                else if (low === "sheet name" || low === "view name" || low === "nombre") raw = item.name || "";
                else if (low === "current revision" || low === "revisión") raw = item.revision || "";
                else if (low === "discipline" || low === "disciplina") raw = item.discipline || "";
                else if (low === "view scale" || low === "escala") raw = item.scale || "";
                else if (low === "view type" || low === "tipo") raw = item.view_type || "";
            }
        }
        return (raw || fallback || "").trim();
    }

    function computeCustomNameJS(item) {
        const tokens = appState.namingTokens;
        if (!tokens || !tokens.length) {
            return sanitizeFilenameJS(item.number ? item.number + "-" + item.name : item.name);
        }
        const segments = [];
        for (const tok of tokens) {
            const val = resolveTokenJS(tok, item);
            if (!val) continue;
            segments.push({
                text: (tok.prefix || "") + val + (tok.suffix || ""),
                sep: tok.separator || ""
            });
        }
        if (!segments.length) {
            return sanitizeFilenameJS(item.number ? item.number + "-" + item.name : item.name);
        }
        let out = "";
        for (let i = 0; i < segments.length; i++) {
            out += segments[i].text;
            if (i < segments.length - 1 && segments[i].sep) {
                out += segments[i].sep;
            }
        }
        return sanitizeFilenameJS(out);
    }

    // =========================================================================
    // 4. NAMING BUILDER UI
    // =========================================================================
    function renderTokenParamSelector() {
        const src = document.getElementById("selTokenSource").value;
        const sel = document.getElementById("selTokenParam");
        const txtCustom = document.getElementById("txtTokenCustom");
        sel.innerHTML = "";

        if (src === "text") {
            sel.classList.add("hidden");
            txtCustom.classList.remove("hidden");
            return;
        }
        sel.classList.remove("hidden");
        txtCustom.classList.add("hidden");

        if (src === "system") {
            SYSTEM_TOKENS.forEach(t => {
                const opt = document.createElement("option");
                opt.value = t.value;
                opt.textContent = t.label;
                sel.appendChild(opt);
            });
            return;
        }

        if (src === "project") {
            const list = appState.projectParams.length ? appState.projectParams : appState.suggestedParams.project;
            list.forEach(p => {
                const opt = document.createElement("option");
                opt.value = p;
                opt.textContent = p + (appState.projectInfo[p] ? " (" + appState.projectInfo[p] + ")" : "");
                sel.appendChild(opt);
            });
            return;
        }

        // Source = element: mostrar sugeridos y todos los parámetros del modelo
        const suggested = new Set([...(appState.suggestedParams.sheet || []), ...(appState.suggestedParams.view || [])]);
        const allParams = appState.elementParams.length ? appState.elementParams : Array.from(suggested);

        const grpSug = document.createElement("optgroup");
        grpSug.label = "Parámetros Principales";
        allParams.filter(p => suggested.has(p)).forEach(p => {
            const opt = document.createElement("option");
            opt.value = p;
            opt.textContent = p;
            grpSug.appendChild(opt);
        });
        if (grpSug.children.length) sel.appendChild(grpSug);

        const grpAll = document.createElement("optgroup");
        grpAll.label = "Todos los Parámetros del Modelo";
        allParams.filter(p => !suggested.has(p)).forEach(p => {
            const opt = document.createElement("option");
            opt.value = p;
            opt.textContent = p;
            grpAll.appendChild(opt);
        });
        if (grpAll.children.length) sel.appendChild(grpAll);
    }

    function renderNamingTokens() {
        const strip = document.getElementById("namingTokensStrip");
        strip.innerHTML = "";

        const previewParts = appState.namingTokens.map((t, idx) => {
            const lbl = t.source === "text" ? '"' + t.param + '"' : "[" + t.param + "]";
            const sep = idx < appState.namingTokens.length - 1 ? (t.separator || "") : "";
            return (t.prefix || "") + lbl + (t.suffix || "") + sep;
        });
        document.getElementById("lblFormulaPreview").textContent = previewParts.join("") || "[Sin campos]";

        appState.namingTokens.forEach((tok, idx) => {
            const chip = document.createElement("div");
            chip.className = "token-chip";
            chip.draggable = true;
            chip.dataset.idx = String(idx);

            chip.addEventListener("dragstart", function (e) {
                appState.dragTokenIdx = idx;
                chip.classList.add("dragging");
                e.dataTransfer.effectAllowed = "move";
            });
            chip.addEventListener("dragend", function () {
                chip.classList.remove("dragging");
                appState.dragTokenIdx = null;
            });
            chip.addEventListener("dragover", function (e) {
                e.preventDefault();
            });
            chip.addEventListener("drop", function (e) {
                e.preventDefault();
                if (appState.dragTokenIdx === null || appState.dragTokenIdx === idx) return;
                const moved = appState.namingTokens.splice(appState.dragTokenIdx, 1)[0];
                appState.namingTokens.splice(idx, 0, moved);
                renderNamingTokens();
                refreshComputedNamesInTable();
            });

            const srcClass = tok.source === "project" ? "src-project" : (tok.source === "system" ? "src-system" : (tok.source === "text" ? "src-text" : ""));
            const srcLabel = tok.source === "project" ? "PRJ" : (tok.source === "system" ? "SYS" : (tok.source === "text" ? "TXT" : "ELM"));

            const top = document.createElement("div");
            top.className = "token-chip-top";
            const nameSpan = document.createElement("span");
            nameSpan.className = "token-param-name";
            nameSpan.title = tok.param;
            nameSpan.textContent = tok.param;
            const srcBadge = document.createElement("span");
            srcBadge.className = "token-source-tag " + srcClass;
            srcBadge.textContent = srcLabel;
            top.append(srcBadge, nameSpan);

            const acts = document.createElement("div");
            acts.className = "token-actions";

            const btnL = document.createElement("button");
            btnL.className = "token-btn";
            btnL.textContent = "◀";
            btnL.disabled = idx === 0;
            btnL.onclick = () => moveToken(idx, -1);

            const btnR = document.createElement("button");
            btnR.className = "token-btn";
            btnR.textContent = "▶";
            btnR.disabled = idx === appState.namingTokens.length - 1;
            btnR.onclick = () => moveToken(idx, 1);

            const btnDel = document.createElement("button");
            btnDel.className = "token-btn del";
            btnDel.textContent = "×";
            btnDel.onclick = () => {
                appState.namingTokens.splice(idx, 1);
                renderNamingTokens();
                refreshComputedNamesInTable();
            };

            acts.append(btnL, btnR, btnDel);
            top.appendChild(acts);

            const fields = document.createElement("div");
            fields.className = "token-chip-fields";

            const inpPre = makeMiniInput(tok.prefix, "Pref", "Prefijo opcional", val => {
                tok.prefix = val;
                updateFormulaLabelOnly();
                refreshComputedNamesInTable();
            });

            let inpCenter;
            if (tok.source === "text") {
                inpCenter = makeMiniInput(tok.param, "Texto fijo...", "Editar texto fijo", val => {
                    tok.param = val;
                    nameSpan.textContent = val || "(Texto vacío)";
                    nameSpan.title = val;
                    updateFormulaLabelOnly();
                    refreshComputedNamesInTable();
                });
                inpCenter.classList.add("token-text-editable");
                inpCenter.dataset.tokenCenterIdx = String(idx);
            } else {
                inpCenter = document.createElement("input");
                inpCenter.type = "text";
                inpCenter.className = "token-mini-input token-param-readonly";
                inpCenter.value = tok.param || "";
                inpCenter.readOnly = true;
                inpCenter.title = "Parámetro: " + (tok.param || "");
            }

            const inpSuf = makeMiniInput(tok.suffix, "Suf", "Sufijo opcional", val => {
                tok.suffix = val;
                updateFormulaLabelOnly();
                refreshComputedNamesInTable();
            });
            const inpSep = makeMiniInput(tok.separator, "Sep", "Separador (- _ .)", val => {
                tok.separator = val;
                updateFormulaLabelOnly();
                refreshComputedNamesInTable();
            });

            fields.append(
                wrapTokenField("Pref.", inpPre),
                wrapTokenField(tok.source === "text" ? "Texto Fijo" : "Campo", inpCenter),
                wrapTokenField("Suf.", inpSuf),
                wrapTokenField("Sep.", inpSep)
            );
            chip.append(top, fields);
            strip.appendChild(chip);
        });
    }

    function wrapTokenField(labelText, inputEl) {
        const col = document.createElement("div");
        col.className = "token-field-col";
        const lbl = document.createElement("span");
        lbl.className = "token-field-lbl";
        lbl.textContent = labelText;
        col.append(lbl, inputEl);
        return col;
    }

    function updateFormulaLabelOnly() {
        const previewParts = appState.namingTokens.map((t, idx) => {
            const lbl = t.source === "text" ? '"' + t.param + '"' : "[" + t.param + "]";
            const sep = idx < appState.namingTokens.length - 1 ? (t.separator || "") : "";
            return (t.prefix || "") + lbl + (t.suffix || "") + sep;
        });
        document.getElementById("lblFormulaPreview").textContent = previewParts.join("") || "[Sin campos]";
    }

    function makeMiniInput(val, placeholder, title, onInput) {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "token-mini-input";
        inp.value = val || "";
        inp.placeholder = placeholder;
        inp.title = title;
        inp.addEventListener("input", () => onInput(inp.value));
        return inp;
    }

    function moveToken(idx, delta) {
        const target = idx + delta;
        if (target < 0 || target >= appState.namingTokens.length) return;
        const item = appState.namingTokens.splice(idx, 1)[0];
        appState.namingTokens.splice(target, 0, item);
        renderNamingTokens();
        refreshComputedNamesInTable();
    }

    function refreshComputedNamesInTable() {
        const cells = document.querySelectorAll("td[data-col='custom_name']");
        const byId = new Map(appState.items.map(it => [it.id, it]));
        cells.forEach(td => {
            const id = Number(td.dataset.itemId);
            const item = byId.get(id);
            if (item) {
                const name = computeCustomNameJS(item);
                td.textContent = name;
                td.title = name;
            }
        });
    }

    // =========================================================================
    // 5. SELECTION TABLE WITH DIRECT COLUMN-HEADER SEARCH & FILTERS
    // =========================================================================
    function getActiveColumns() {
        const cols = [...BASE_COLUMNS];
        appState.extraColumns.forEach(paramName => {
            cols.push({
                key: "param:" + paramName,
                label: paramName,
                width: "145px",
                type: "param",
                paramName: paramName
            });
        });
        return cols;
    }

    function getCellValue(item, col) {
        if (col.key === "kind") return item.kind === "sheet" ? "Plano" : "Vista";
        if (col.key === "custom_name") return computeCustomNameJS(item);
        if (col.type === "param") return lookupCI(item.params, col.paramName);
        return String(item[col.key] || "");
    }

    function getModeScopedItems() {
        return appState.items.filter(it => {
            if (appState.viewMode === "sheet" && it.kind !== "sheet") return false;
            if (appState.viewMode === "view" && it.kind !== "view") return false;
            if (!appState.includePlaceholders && it.is_placeholder) return false;
            return true;
        });
    }

    function getFilteredAndSortedItems() {
        const cols = getActiveColumns();
        const scoped = getModeScopedItems();

        const filtered = scoped.filter(it => {
            if (appState.onlyChecked && !appState.checkedIds.has(it.id)) return false;
            for (const col of cols) {
                const txtQ = (appState.colTextFilters[col.key] || "").trim().toLowerCase();
                const valSet = appState.colValueFilters[col.key];
                if (!txtQ && !valSet) continue;

                const cellVal = getCellValue(it, col);
                if (txtQ && !cellVal.toLowerCase().includes(txtQ)) return false;
                if (valSet && !valSet.has(cellVal || "(Vacío)")) return false;
            }
            return true;
        });

        const sortColObj = cols.find(c => c.key === appState.sortCol);
        if (sortColObj) {
            const mult = appState.sortAsc ? 1 : -1;
            filtered.sort((a, b) => {
                const va = getCellValue(a, sortColObj).toLowerCase();
                const vb = getCellValue(b, sortColObj).toLowerCase();
                return va.localeCompare(vb, "es", { numeric: true }) * mult;
            });
        }
        return filtered;
    }

    function renderSelectionHeader() {
        const thead = document.getElementById("selectionThead");
        thead.innerHTML = "";
        const tr = document.createElement("tr");

        // Columna 0: Checkbox maestro + filtro rápido de Solo Marcados
        const thChk = document.createElement("th");
        thChk.id = "thChkColumn";
        thChk.style.width = "46px";
        thChk.style.textAlign = "center";
        if (appState.onlyChecked) thChk.classList.add("th-filtered");

        const chkAll = document.createElement("input");
        chkAll.type = "checkbox";
        chkAll.id = "chkMasterSelect";
        chkAll.title = "Marcar / Desmarcar todos los visibles";
        chkAll.addEventListener("change", () => {
            if (chkAll.checked) checkAllVisible();
            else uncheckAllVisible();
        });

        const btnColOnlyChk = document.createElement("button");
        btnColOnlyChk.id = "btnColOnlyChecked";
        btnColOnlyChk.className = "th-chk-filter-btn" + (appState.onlyChecked ? " active" : "");
        btnColOnlyChk.textContent = "✓";
        btnColOnlyChk.title = "Filtrar para mostrar solo planos/vistas marcados";
        btnColOnlyChk.addEventListener("click", () => toggleOnlyChecked(!appState.onlyChecked));

        thChk.append(chkAll, btnColOnlyChk);
        tr.appendChild(thChk);

        const cols = getActiveColumns();
        cols.forEach(col => {
            const th = document.createElement("th");
            th.style.minWidth = col.width;
            th.dataset.colKey = col.key;

            const hasFilter = !!(appState.colTextFilters[col.key] || appState.colValueFilters[col.key]);
            if (hasFilter) th.classList.add("th-filtered");

            // Título + indicador de ordenación
            const titleRow = document.createElement("div");
            titleRow.className = "th-title-row";
            titleRow.title = "Clic para ordenar por " + col.label;
            const sortSymbol = appState.sortCol === col.key ? (appState.sortAsc ? "▲" : "▼") : "⇅";
            titleRow.innerHTML = `<span>${escapeHtml(col.label)}</span><span class="sort-ind">${sortSymbol}</span>`;
            titleRow.addEventListener("click", () => {
                if (appState.sortCol === col.key) appState.sortAsc = !appState.sortAsc;
                else { appState.sortCol = col.key; appState.sortAsc = true; }
                updateSortIndicators();
                renderSelectionRows();
            });

            // Filtro de búsqueda + selector valores únicos directo en la cabecera
            const filterRow = document.createElement("div");
            filterRow.className = "th-filter-row";

            const inp = document.createElement("input");
            inp.type = "text";
            inp.className = "th-filter-input";
            inp.placeholder = "Filtrar...";
            inp.value = appState.colTextFilters[col.key] || "";
            inp.addEventListener("input", () => {
                appState.colTextFilters[col.key] = inp.value;
                updateHeaderFilterHighlights();
                renderSelectionRows();
            });

            const btnVal = document.createElement("button");
            btnVal.className = "th-filter-btn" + (appState.colValueFilters[col.key] ? " active" : "");
            btnVal.textContent = "▾";
            btnVal.title = "Filtrar por valores de " + col.label;
            btnVal.addEventListener("click", (e) => {
                e.stopPropagation();
                openColFilterPopover(col, btnVal);
            });

            filterRow.append(inp, btnVal);
            th.append(titleRow, filterRow);
            tr.appendChild(th);
        });

        thead.appendChild(tr);
        updateClearFiltersButtonVisibility();
    }

    function updateSortIndicators() {
        document.querySelectorAll("#selectionThead th[data-col-key]").forEach(th => {
            const key = th.dataset.colKey;
            const ind = th.querySelector(".sort-ind");
            if (ind) {
                ind.textContent = appState.sortCol === key ? (appState.sortAsc ? "▲" : "▼") : "⇅";
            }
        });
    }

    function updateHeaderFilterHighlights() {
        document.querySelectorAll("#selectionThead th[data-col-key]").forEach(th => {
            const key = th.dataset.colKey;
            const active = !!(appState.colTextFilters[key] || appState.colValueFilters[key]);
            th.classList.toggle("th-filtered", active);
            const btn = th.querySelector(".th-filter-btn");
            if (btn) btn.classList.toggle("active", !!appState.colValueFilters[key]);
        });
        updateClearFiltersButtonVisibility();
    }

    function toggleOnlyChecked(enabled) {
        appState.onlyChecked = !!enabled;
        updateOnlyCheckedUI();
        updateClearFiltersButtonVisibility();
        renderSelectionRows();
    }

    function updateOnlyCheckedUI() {
        const chk = document.getElementById("chkOnlyChecked");
        if (chk) chk.checked = appState.onlyChecked;
        const pill = document.getElementById("lblOnlyCheckedToggle");
        if (pill) pill.classList.toggle("active", appState.onlyChecked);
        const btn = document.getElementById("btnColOnlyChecked");
        if (btn) btn.classList.toggle("active", appState.onlyChecked);
        const thChk = document.getElementById("thChkColumn");
        if (thChk) thChk.classList.toggle("th-filtered", appState.onlyChecked);
    }

    function updateClearFiltersButtonVisibility() {
        const anyFilter = appState.onlyChecked ||
            Object.values(appState.colTextFilters).some(v => v && v.trim()) ||
            Object.keys(appState.colValueFilters).length > 0;
        document.getElementById("btnClearColumnFilters").classList.toggle("hidden", !anyFilter);
    }

    function openColFilterPopover(col, anchorBtn) {
        const pop = document.getElementById("colFilterPopover");
        if (appState.activePopoverCol === col.key && !pop.classList.contains("hidden")) {
            pop.classList.add("hidden");
            appState.activePopoverCol = null;
            return;
        }
        appState.activePopoverCol = col.key;
        document.getElementById("lblColFilterTitle").textContent = "Valores: " + col.label;

        const scoped = getModeScopedItems();
        const uniqueVals = Array.from(new Set(scoped.map(it => getCellValue(it, col) || "(Vacío)")))
            .sort((a, b) => a.localeCompare(b, "es", { numeric: true }));

        const listEl = document.getElementById("colFilterValuesList");
        listEl.innerHTML = "";

        const activeSet = appState.colValueFilters[col.key];
        uniqueVals.forEach(val => {
            const lbl = document.createElement("label");
            lbl.className = "popover-item";
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.checked = !activeSet || activeSet.has(val);
            chk.addEventListener("change", () => {
                if (!appState.colValueFilters[col.key]) {
                    appState.colValueFilters[col.key] = new Set(uniqueVals);
                }
                if (chk.checked) appState.colValueFilters[col.key].add(val);
                else appState.colValueFilters[col.key].delete(val);

                if (appState.colValueFilters[col.key].size === uniqueVals.length) {
                    delete appState.colValueFilters[col.key];
                }
                updateHeaderFilterHighlights();
                renderSelectionRows();
            });
            const span = document.createElement("span");
            span.textContent = val;
            lbl.append(chk, span);
            listEl.appendChild(lbl);
        });

        const rect = anchorBtn.getBoundingClientRect();
        pop.style.left = Math.min(rect.left, window.innerWidth - 260) + "px";
        pop.style.top = (rect.bottom + 4) + "px";
        pop.classList.remove("hidden");
    }

    function renderSelectionRows() {
        const tbody = document.getElementById("selectionTbody");
        tbody.innerHTML = "";

        const cols = getActiveColumns();
        const rows = getFilteredAndSortedItems();
        const frag = document.createDocumentFragment();

        rows.forEach((item, rowIndex) => {
            const tr = document.createElement("tr");
            const isChecked = appState.checkedIds.has(item.id);
            if (isChecked) tr.classList.add("row-checked");

            const tdChk = document.createElement("td");
            tdChk.style.textAlign = "center";
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.checked = isChecked;
            chk.addEventListener("click", (e) => {
                if (e.shiftKey && appState.lastClickedId !== null) {
                    const prevIdx = rows.findIndex(r => r.id === appState.lastClickedId);
                    if (prevIdx !== -1) {
                        const start = Math.min(prevIdx, rowIndex);
                        const end = Math.max(prevIdx, rowIndex);
                        for (let i = start; i <= end; i++) {
                            if (chk.checked) appState.checkedIds.add(rows[i].id);
                            else appState.checkedIds.delete(rows[i].id);
                        }
                        appState.lastClickedId = item.id;
                        renderSelectionRows();
                        updateAllKpis();
                        return;
                    }
                }
                if (chk.checked) appState.checkedIds.add(item.id);
                else appState.checkedIds.delete(item.id);
                appState.lastClickedId = item.id;
                tr.classList.toggle("row-checked", chk.checked);
                updateMasterCheckState(rows);
                updateAllKpis();
            });
            tdChk.appendChild(chk);
            tr.appendChild(tdChk);

            cols.forEach(col => {
                const td = document.createElement("td");
                const val = getCellValue(item, col);
                if (col.key === "kind") {
                    td.innerHTML = item.kind === "sheet"
                        ? '<span class="kind-pill kind-sheet">Plano</span>'
                        : '<span class="kind-pill kind-view">Vista</span>';
                } else if (col.key === "custom_name") {
                    td.className = "mono-cell";
                    td.dataset.col = "custom_name";
                    td.dataset.itemId = String(item.id);
                    td.textContent = val;
                    td.title = val;
                } else {
                    td.textContent = val;
                    td.title = val;
                }
                tr.appendChild(td);
            });

            frag.appendChild(tr);
        });

        tbody.appendChild(frag);
        updateMasterCheckState(rows);

        const totalScoped = getModeScopedItems().length;
        document.getElementById("lblSelectionStats").textContent =
            `Mostrando ${rows.length} de ${totalScoped} elementos (${appState.checkedIds.size} seleccionados)`;
    }

    function updateMasterCheckState(visibleRows) {
        const master = document.getElementById("chkMasterSelect");
        if (!master) return;
        if (!visibleRows.length) {
            master.checked = false;
            master.indeterminate = false;
            return;
        }
        const checkedCount = visibleRows.filter(r => appState.checkedIds.has(r.id)).length;
        master.checked = checkedCount === visibleRows.length;
        master.indeterminate = checkedCount > 0 && checkedCount < visibleRows.length;
    }

    function checkAllVisible() {
        getFilteredAndSortedItems().forEach(r => appState.checkedIds.add(r.id));
        renderSelectionRows();
        updateAllKpis();
    }

    function uncheckAllVisible() {
        getFilteredAndSortedItems().forEach(r => appState.checkedIds.delete(r.id));
        renderSelectionRows();
        updateAllKpis();
    }

    function renderColumnsMenu() {
        const listEl = document.getElementById("columnsMenuList");
        const q = (document.getElementById("txtSearchColumns").value || "").trim().toLowerCase();
        listEl.innerHTML = "";
        const baseLabels = new Set(["Sheet Number", "Sheet Name", "Current Revision", "View Name", "View Type"]);

        appState.elementParams.filter(p => !baseLabels.has(p) && (!q || p.toLowerCase().includes(q))).forEach(p => {
            const lbl = document.createElement("label");
            lbl.className = "popover-item";
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.checked = appState.extraColumns.includes(p);
            chk.addEventListener("change", () => {
                if (chk.checked && !appState.extraColumns.includes(p)) {
                    appState.extraColumns.push(p);
                } else if (!chk.checked) {
                    appState.extraColumns = appState.extraColumns.filter(x => x !== p);
                }
                renderSelectionHeader();
                renderSelectionRows();
            });
            lbl.append(chk, document.createTextNode(p));
            listEl.appendChild(lbl);
        });
    }

    // =========================================================================
    // 6. SETS & PRESETS MANAGEMENT
    // =========================================================================
    function renderSetsDropdown(activeSource, activeName) {
        const sel = document.getElementById("selSelectionSet");
        sel.innerHTML = '<option value="">-- Seleccionar Set --</option>';

        const revitSets = appState.revitSets || [];
        if (revitSets.length) {
            const grp = document.createElement("optgroup");
            grp.label = "Sets de Revit (ViewSheetSet)";
            revitSets.forEach(s => {
                const opt = document.createElement("option");
                opt.value = "revit::" + s.name;
                opt.textContent = `${s.name} (${s.count})`;
                if (activeSource === "revit" && activeName === s.name) opt.selected = true;
                grp.appendChild(opt);
            });
            sel.appendChild(grp);
        }

        const jsonSets = (appState.presetsStore && appState.presetsStore.selection_sets) || [];
        if (jsonSets.length) {
            const grpJ = document.createElement("optgroup");
            grpJ.label = "Sets JSON (Locales)";
            jsonSets.forEach(s => {
                const opt = document.createElement("option");
                opt.value = "json::" + s.name;
                opt.textContent = `${s.name} (${s.count || (s.items || []).length})`;
                if (activeSource === "json" && activeName === s.name) opt.selected = true;
                grpJ.appendChild(opt);
            });
            sel.appendChild(grpJ);
        }
    }

    function loadSelectedSet() {
        const val = document.getElementById("selSelectionSet").value;
        if (!val) return;
        const idx = val.indexOf("::");
        const source = val.slice(0, idx);
        const name = val.slice(idx + 2);

        if (source === "revit") {
            const found = appState.revitSets.find(s => s.name === name);
            if (!found) return;
            appState.checkedIds = new Set(found.element_ids || []);
            // Si el set incluye vistas y estamos en solo planos, cambiar a Ambos
            const hasViews = appState.items.some(it => appState.checkedIds.has(it.id) && it.kind === "view");
            const hasSheets = appState.items.some(it => appState.checkedIds.has(it.id) && it.kind === "sheet");
            if (hasViews && hasSheets) setViewMode("both");
            else if (hasViews && !hasSheets) setViewMode("view");
            renderSelectionRows();
            updateAllKpis();
            showToast(`Set de Revit '${name}' cargado (${appState.checkedIds.size} elementos).`, "success");
        } else {
            const jsonSets = (appState.presetsStore && appState.presetsStore.selection_sets) || [];
            const found = jsonSets.find(s => s.name === name);
            if (!found) return;
            const idSet = new Set();
            const allById = new Map(appState.items.map(it => [it.id, it]));
            (found.items || []).forEach(entry => {
                if (allById.has(entry.id)) {
                    idSet.add(entry.id);
                } else {
                    const match = appState.items.find(it =>
                        it.kind === entry.kind && it.number === entry.number && it.name === entry.name
                    );
                    if (match) idSet.add(match.id);
                }
            });
            appState.checkedIds = idSet;
            renderSelectionRows();
            updateAllKpis();
            showToast(`Set JSON '${name}' cargado (${idSet.size} elementos).`, "success");
        }
    }

    function renderPresetsDropdowns() {
        const selNaming = document.getElementById("selNamingPreset");
        selNaming.innerHTML = '<option value="">Cargar fórmula guardada...</option>';
        ((appState.presetsStore && appState.presetsStore.naming_presets) || []).forEach(p => {
            const opt = document.createElement("option");
            opt.value = p.name;
            opt.textContent = p.name;
            selNaming.appendChild(opt);
        });

        const selProf = document.getElementById("selExportProfile");
        selProf.innerHTML = '<option value="">Perfiles guardados...</option>';
        ((appState.presetsStore && appState.presetsStore.export_profiles) || []).forEach(p => {
            const opt = document.createElement("option");
            opt.value = p.name;
            opt.textContent = p.name;
            selProf.appendChild(opt);
        });

        const selRec = document.getElementById("selRecentPaths");
        selRec.innerHTML = '<option value="">Recientes...</option>';
        ((appState.presetsStore && appState.presetsStore.recent_paths) || []).forEach(path => {
            const opt = document.createElement("option");
            opt.value = path;
            opt.textContent = path;
            selRec.appendChild(opt);
        });
    }

    function populateDynamicDropdowns() {
        const selCadSetup = document.getElementById("selCadSetup");
        const prevCad = selCadSetup.value;
        selCadSetup.innerHTML = '<option value="">&lt;Configuración por defecto en sesión&gt;</option>';
        (appState.dwgSetups || []).forEach(name => {
            const opt = document.createElement("option");
            opt.value = name;
            opt.textContent = name;
            selCadSetup.appendChild(opt);
        });
        if (prevCad) selCadSetup.value = prevCad;

        const selSubParam = document.getElementById("selSubfolderParam");
        const prevSub = selSubParam.value;
        selSubParam.innerHTML = '<option value="">(Ninguna)</option>';
        (appState.elementParams || []).forEach(p => {
            const opt = document.createElement("option");
            opt.value = p;
            opt.textContent = p;
            selSubParam.appendChild(opt);
        });
        if (prevSub) selSubParam.value = prevSub;
    }

    // =========================================================================
    // 7. CONFIG COLLECTION & FORMATS
    // =========================================================================
    function collectCurrentConfig() {
        return {
            naming_tokens: appState.namingTokens,
            formats: {
                pdf: {
                    enabled: document.getElementById("chkPdfEnabled").checked,
                    combine: document.getElementById("chkExportCombinePdf").checked,
                    combined_filename: document.getElementById("txtExportCombinedName").value,
                    paper_size: document.getElementById("selPdfPaperSize").value,
                    orientation: document.getElementById("selPdfOrientation").value,
                    placement: document.getElementById("selPdfPlacement").value,
                    offset_x_mm: Number(document.getElementById("numPdfOffsetX").value || 0),
                    offset_y_mm: Number(document.getElementById("numPdfOffsetY").value || 0),
                    zoom_mode: document.getElementById("selPdfZoomMode").value,
                    zoom_percentage: Number(document.getElementById("numPdfZoomPct").value || 100),
                    processing: document.getElementById("selPdfProcessing").value,
                    raster_quality: document.getElementById("selPdfRasterQuality").value,
                    color_depth: document.getElementById("selPdfColorDepth").value,
                    hide_ref_planes: document.getElementById("chkPdfHideRefPlanes").checked,
                    hide_unreferenced_tags: document.getElementById("chkPdfHideUnrefTags").checked,
                    hide_scope_boxes: document.getElementById("chkPdfHideScopeBoxes").checked,
                    hide_crop_boundaries: document.getElementById("chkPdfHideCrop").checked,
                    crop_to_titleblock: document.getElementById("chkPdfCropToTitleblock").checked,
                    replace_halftone: document.getElementById("chkPdfReplaceHalftone").checked,
                    view_links_in_blue: document.getElementById("chkPdfLinksBlue").checked,
                    mask_coincident_lines: document.getElementById("chkPdfMaskCoincident").checked,
                    stop_on_error: document.getElementById("chkPdfStopOnError").checked
                },
                dwg: buildCadCfg(document.getElementById("chkDwgEnabled").checked),
                dxf: buildCadCfg(document.getElementById("chkDxfEnabled").checked),
                img: {
                    enabled: document.getElementById("chkImgEnabled").checked,
                    file_type: document.getElementById("selImgFileType").value,
                    zoom_mode: document.getElementById("selImgZoomMode").value,
                    resolution: document.getElementById("selImgResolution").value,
                    pixel_size: Number(document.getElementById("numImgPixels").value || 2400),
                    fit_direction: document.getElementById("selImgFitDir").value,
                    zoom_percentage: Number(document.getElementById("numImgZoomPct").value || 100)
                }
            },
            export: {
                output_dir: document.getElementById("txtOutputDir").value,
                subfolder_by_format: document.getElementById("chkSubfolderByFormat").checked,
                subfolder_param: document.getElementById("selSubfolderParam").value,
                overwrite_policy: document.getElementById("selOverwritePolicy").value,
                auto_save_report: document.getElementById("chkAutoSaveReport").checked
            }
        };
    }

    function buildCadCfg(enabled) {
        return {
            enabled: enabled,
            setup_name: document.getElementById("selCadSetup").value,
            file_version: document.getElementById("selCadVersion").value,
            target_unit: document.getElementById("selCadUnits").value,
            coords_mode: document.getElementById("selCadCoords").value,
            colors_mode: document.getElementById("selCadColors").value,
            solids_mode: document.getElementById("selCadSolids").value,
            merged_views: document.getElementById("selCadMerged").value === "true",
            hide_scope_boxes: document.getElementById("chkCadHideScopeBoxes").checked,
            hide_ref_planes: document.getElementById("chkCadHideRefPlanes").checked,
            hide_unreferenced_tags: document.getElementById("chkCadHideUnrefTags").checked,
            clean_pcp: document.getElementById("chkCadCleanPcp").checked
        };
    }

    function applyConfigToUI(cfg) {
        if (cfg.naming_tokens && Array.isArray(cfg.naming_tokens)) {
            appState.namingTokens = cfg.naming_tokens;
            renderNamingTokens();
            refreshComputedNamesInTable();
        }
        const fmts = cfg.formats || {};
        if (fmts.pdf) {
            const p = fmts.pdf;
            document.getElementById("chkPdfEnabled").checked = !!p.enabled;
            document.getElementById("chkExportCombinePdf").checked = !!p.combine;
            if (p.combined_filename) document.getElementById("txtExportCombinedName").value = p.combined_filename;
            if (p.paper_size) document.getElementById("selPdfPaperSize").value = p.paper_size;
            if (p.orientation) document.getElementById("selPdfOrientation").value = p.orientation;
            if (p.placement) document.getElementById("selPdfPlacement").value = p.placement;
            if (p.offset_x_mm !== undefined) document.getElementById("numPdfOffsetX").value = p.offset_x_mm;
            if (p.offset_y_mm !== undefined) document.getElementById("numPdfOffsetY").value = p.offset_y_mm;
            if (p.zoom_mode) document.getElementById("selPdfZoomMode").value = p.zoom_mode;
            if (p.zoom_percentage !== undefined) document.getElementById("numPdfZoomPct").value = p.zoom_percentage;
            if (p.processing) document.getElementById("selPdfProcessing").value = p.processing;
            if (p.raster_quality) document.getElementById("selPdfRasterQuality").value = p.raster_quality;
            if (p.color_depth) document.getElementById("selPdfColorDepth").value = p.color_depth;
            document.getElementById("chkPdfHideRefPlanes").checked = p.hide_ref_planes !== false;
            document.getElementById("chkPdfHideUnrefTags").checked = p.hide_unreferenced_tags !== false;
            document.getElementById("chkPdfHideScopeBoxes").checked = p.hide_scope_boxes !== false;
            document.getElementById("chkPdfHideCrop").checked = p.hide_crop_boundaries !== false;
            document.getElementById("chkPdfCropToTitleblock").checked = p.crop_to_titleblock !== false;
            document.getElementById("chkPdfReplaceHalftone").checked = !!p.replace_halftone;
            document.getElementById("chkPdfLinksBlue").checked = !!p.view_links_in_blue;
            document.getElementById("chkPdfMaskCoincident").checked = !!p.mask_coincident_lines;
            document.getElementById("chkPdfStopOnError").checked = !!p.stop_on_error;
        }
        const cadSrc = fmts.dwg || fmts.dxf;
        if (fmts.dwg) document.getElementById("chkDwgEnabled").checked = !!fmts.dwg.enabled;
        if (fmts.dxf) document.getElementById("chkDxfEnabled").checked = !!fmts.dxf.enabled;
        if (cadSrc) {
            if (cadSrc.setup_name !== undefined) document.getElementById("selCadSetup").value = cadSrc.setup_name;
            if (cadSrc.file_version) document.getElementById("selCadVersion").value = cadSrc.file_version;
            if (cadSrc.target_unit) document.getElementById("selCadUnits").value = cadSrc.target_unit;
            if (cadSrc.coords_mode) document.getElementById("selCadCoords").value = cadSrc.coords_mode;
            if (cadSrc.colors_mode) document.getElementById("selCadColors").value = cadSrc.colors_mode;
            if (cadSrc.solids_mode) document.getElementById("selCadSolids").value = cadSrc.solids_mode;
            document.getElementById("selCadMerged").value = cadSrc.merged_views !== false ? "true" : "false";
            document.getElementById("chkCadHideScopeBoxes").checked = cadSrc.hide_scope_boxes !== false;
            document.getElementById("chkCadHideRefPlanes").checked = cadSrc.hide_ref_planes !== false;
            document.getElementById("chkCadHideUnrefTags").checked = cadSrc.hide_unreferenced_tags !== false;
            document.getElementById("chkCadCleanPcp").checked = cadSrc.clean_pcp !== false;
        }
        if (fmts.img) {
            const im = fmts.img;
            document.getElementById("chkImgEnabled").checked = !!im.enabled;
            if (im.file_type) document.getElementById("selImgFileType").value = im.file_type;
            if (im.zoom_mode) document.getElementById("selImgZoomMode").value = im.zoom_mode;
            if (im.resolution) document.getElementById("selImgResolution").value = im.resolution;
            if (im.pixel_size !== undefined) document.getElementById("numImgPixels").value = im.pixel_size;
            if (im.fit_direction) document.getElementById("selImgFitDir").value = im.fit_direction;
            if (im.zoom_percentage !== undefined) document.getElementById("numImgZoomPct").value = im.zoom_percentage;
        }
        if (cfg.export) {
            if (cfg.export.output_dir) document.getElementById("txtOutputDir").value = cfg.export.output_dir;
            document.getElementById("chkSubfolderByFormat").checked = cfg.export.subfolder_by_format !== false;
            if (cfg.export.subfolder_param !== undefined) document.getElementById("selSubfolderParam").value = cfg.export.subfolder_param;
            if (cfg.export.overwrite_policy) document.getElementById("selOverwritePolicy").value = cfg.export.overwrite_policy;
            document.getElementById("chkAutoSaveReport").checked = !!cfg.export.auto_save_report;
        }
        updateCadLayoutInfoBox();
        syncFormatCardStates();
        updateAllKpis();
    }

    function applyImportedConfig(data) {
        if (data.config) applyConfigToUI(data.config);
        else if (data.formats || data.naming_tokens) applyConfigToUI(data);
        if (Array.isArray(data.checked_ids)) {
            appState.checkedIds = new Set(data.checked_ids);
            renderSelectionRows();
            updateAllKpis();
        }
    }

    function updateCadLayoutInfoBox() {
        const box = document.getElementById("cadLayoutInfoBox");
        if (!box) return;
        const unit = (document.getElementById("selCadUnits") || {}).value || "MeterLayout1to1";
        if (unit === "MeterLayout1to1") {
            if (appState.hasAutoCadConsole) {
                box.innerHTML = "<strong>AutoCAD detectado en el equipo:</strong> Se exportará el Espacio Modelo en metros y PyExporter ajustará automáticamente cada Layout a escala 1:1 en mm y su tamaño ISO.";
            } else {
                box.innerHTML = "<strong>AutoCAD no detectado en este puesto:</strong> La exportación en metros funcionará sin errores, omitiendo el post-procesado automático del Layout (el Espacio Papel quedará en metros).";
            }
        } else if (unit === "Millimeter") {
            box.innerHTML = "<strong>Milímetros (mm):</strong> Exporta Modelo y Layout a escala 1:1 en milímetros sin requerir AutoCAD. La API nativa de Revit no asigna tamaño de papel al Page Setup.";
        } else {
            box.innerHTML = "<strong>Nota Layout DWG:</strong> La API nativa de Revit (<code>DWGExportOptions</code>) exporta Modelo y Espacio Papel en la unidad seleccionada y no configura el Page Setup de AutoCAD.";
        }
    }

    function syncFormatCardStates() {
        const pdfOn = document.getElementById("chkPdfEnabled").checked;
        const dwgOn = document.getElementById("chkDwgEnabled").checked;
        const dxfOn = document.getElementById("chkDxfEnabled").checked;
        const imgOn = document.getElementById("chkImgEnabled").checked;

        document.getElementById("cardPdf").classList.toggle("card-disabled", !pdfOn);
        document.getElementById("cardCad").classList.toggle("card-disabled", !dwgOn && !dxfOn);
        document.getElementById("cardImg").classList.toggle("card-disabled", !imgOn);

        const expCombine = document.getElementById("chkExportCombinePdf");
        const expName = document.getElementById("txtExportCombinedName");
        const pdfCombined = !!(expCombine && expCombine.checked);
        if (expName) expName.classList.toggle("hidden", !pdfCombined);
        const expLbl = document.getElementById("lblExportCombineToggle");
        if (expLbl) expLbl.classList.toggle("active", pdfCombined);

        const activeNames = [];
        if (pdfOn) activeNames.push("PDF");
        if (dwgOn) activeNames.push("DWG");
        if (dxfOn) activeNames.push("DXF");
        if (imgOn) activeNames.push("IMG");

        const fmtLabel = activeNames.length ? activeNames.join(" · ") : "Ninguno";
        document.getElementById("kpiFormats").textContent = fmtLabel;
        document.getElementById("badgeTabFormat").textContent = fmtLabel;
    }

    function updateAllKpis() {
        const selCount = appState.checkedIds.size;
        document.getElementById("kpiSelected").textContent = String(selCount);
        document.getElementById("badgeTabSelection").textContent = String(selCount);
        const onlyCnt = document.getElementById("lblOnlyCheckedCount");
        if (onlyCnt) onlyCnt.textContent = String(selCount);

        const cfg = collectCurrentConfig();
        const fmts = cfg.formats;
        const activeCount = [fmts.pdf.enabled, fmts.dwg.enabled, fmts.dxf.enabled, fmts.img.enabled].filter(Boolean).length;

        let estFiles = 0;
        if (selCount > 0 && activeCount > 0) {
            if (fmts.pdf.enabled && fmts.pdf.combine) {
                estFiles = 1 + selCount * (activeCount - 1);
            } else {
                estFiles = selCount * activeCount;
            }
        }
        document.getElementById("kpiQueue").textContent = String(estFiles);
        document.getElementById("badgeTabExport").textContent = String(estFiles);
        syncFormatCardStates();
    }

    // =========================================================================
    // 8. TAB 3: PREVIEWER, MANIFEST & EXPORT EXECUTION
    // =========================================================================
    function getSelectedItemsOrdered() {
        return appState.items.filter(it => appState.checkedIds.has(it.id));
    }

    function requestManifestBuild() {
        const selectedItems = getSelectedItemsOrdered();
        const config = collectCurrentConfig();
        postToRevit("build_manifest", {
            selected_items: selectedItems,
            config: config
        });
    }

    function applyBuiltManifest(manifest) {
        appState.manifestTasks = manifest.tasks || [];
        const summary = manifest.summary || {};

        document.getElementById("lblManifestSummary").textContent =
            `${appState.manifestTasks.length} archivos planificados`;

        const warnEl = document.getElementById("lblManifestWarnings");
        const wCount = summary.warnings_count || 0;
        warnEl.textContent = `${wCount} avisos`;
        warnEl.classList.toggle("hidden", wCount === 0);

        renderManifestTable();
        if (appState.manifestTasks.length) {
            selectManifestRow(0);
        } else {
            clearVisualPreview();
        }
    }

    function renderManifestTable(postExportRows) {
        const tbody = document.getElementById("manifestTbody");
        tbody.innerHTML = "";
        const reportMap = new Map();
        if (postExportRows) {
            postExportRows.forEach((r, i) => reportMap.set(i, r));
        }

        const frag = document.createDocumentFragment();
        appState.manifestTasks.forEach((t, idx) => {
            const tr = document.createElement("tr");
            if (idx === appState.selectedTaskIdx) tr.classList.add("row-selected-preview");
            tr.style.cursor = "pointer";
            tr.onclick = () => selectManifestRow(idx);

            const fmtCls = "fmt-" + t.format.toLowerCase();
            const post = reportMap.get(idx);
            let statusHtml = "";
            if (post) {
                if (post.status === "success") {
                    statusHtml = `<span class="status-badge st-ok">OK (${post.size_kb} KB)</span>`;
                } else if (post.status === "skipped") {
                    statusHtml = `<span class="status-badge st-warn">OMITIDO</span>`;
                } else {
                    statusHtml = `<span class="status-badge st-err" title="${escapeHtml(post.message)}">ERROR</span>`;
                }
            } else if (t.has_warning) {
                statusHtml = `<span class="status-badge st-warn" title="${escapeHtml((t.warnings || []).join(' | '))}">Aviso</span>`;
            } else {
                statusHtml = `<span class="status-badge st-ready">Listo</span>`;
            }

            tr.innerHTML =
                `<td>${idx + 1}</td>` +
                `<td><span class="fmt-pill ${fmtCls}">${escapeHtml(t.format)}</span></td>` +
                `<td>${escapeHtml(t.number)}</td>` +
                `<td title="${escapeHtml(t.element_name)}">${escapeHtml(t.element_name)}</td>` +
                `<td>${escapeHtml(t.paper_label)}</td>` +
                `<td class="mono-cell" title="${escapeHtml(t.full_path)}">${escapeHtml(t.full_path)}</td>` +
                `<td>${statusHtml}</td>`;

            frag.appendChild(tr);
        });
        tbody.appendChild(frag);
    }

    function selectManifestRow(idx) {
        appState.selectedTaskIdx = idx;
        const rows = document.querySelectorAll("#manifestTbody tr");
        rows.forEach((r, i) => r.classList.toggle("row-selected-preview", i === idx));

        const task = appState.manifestTasks[idx];
        if (!task) return;

        const meta = task.item_meta || {};
        const warns = (task.warnings || []).length
            ? `<div style="color:#d97706;margin-top:3px;"><strong>Avisos:</strong> ${escapeHtml(task.warnings.join(" • "))}</div>`
            : "";

        document.getElementById("previewMetaCard").innerHTML =
            `<div><strong>${escapeHtml(task.number)} — ${escapeHtml(task.element_name)}</strong> ` +
            `<span class="fmt-pill fmt-${task.format.toLowerCase()}" style="margin-left:6px;">${escapeHtml(task.format)}</span></div>` +
            `<div class="muted-text" style="margin-top:2px;">Papel: ${escapeHtml(meta.paper_label || task.paper_label)} • ` +
            `Orientación: ${escapeHtml(meta.orientation || "-")} • Carátula: ${escapeHtml(meta.titleblock_name || "N/A")}</div>` +
            `<div class="mono-cell" style="margin-top:3px;font-size:11px;color:#475569;">${escapeHtml(task.full_path)}</div>` +
            warns;

        const btnThumb = document.getElementById("btnRenderThumbnail");
        btnThumb.disabled = !task.element_id;
        btnThumb.dataset.elementId = String(task.element_id || "");

        displayThumbnailOrCanvas(task.element_id, false, meta);
    }

    function displayThumbnailOrCanvas(elementId, preferThumbnail, itemMeta) {
        const canvas = document.getElementById("sheetPreviewCanvas");
        const img = document.getElementById("sheetThumbnailImg");
        const cached = appState.thumbnailCache[elementId];

        if (preferThumbnail && cached) {
            canvas.classList.add("hidden");
            img.src = cached;
            img.classList.remove("hidden");
            return;
        }
        img.classList.add("hidden");
        canvas.classList.remove("hidden");

        const meta = itemMeta || (appState.items.find(it => it.id === elementId)) || {};
        draw2DSheetPreview(canvas, meta);
    }

    function draw2DSheetPreview(canvas, item) {
        const stage = document.getElementById("previewStage");
        const maxW = Math.max(260, stage.clientWidth - 36);
        const maxH = Math.max(180, stage.clientHeight - 36);

        let wMm = Number(item.width_mm || 0);
        let hMm = Number(item.height_mm || 0);
        if (wMm <= 0 || hMm <= 0) {
            wMm = 420;
            hMm = 297;
        }
        const scale = Math.min(maxW / wMm, maxH / hMm);
        const drawW = Math.round(wMm * scale);
        const drawH = Math.round(hMm * scale);

        canvas.width = drawW;
        canvas.height = drawH;
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, drawW, drawH);

        // Fondo hoja
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, drawW, drawH);
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 2;
        ctx.strokeRect(1, 1, drawW - 2, drawH - 2);

        // Marco interior carátula
        const margin = Math.max(6, Math.round(Math.min(drawW, drawH) * 0.035));
        ctx.strokeStyle = "#475569";
        ctx.lineWidth = 1;
        ctx.strokeRect(margin, margin, drawW - margin * 2, drawH - margin * 2);

        // Cajetín inferior derecho (simbólico si es plano)
        if (item.kind === "sheet") {
            const tbW = Math.round((drawW - margin * 2) * 0.24);
            const tbH = Math.round((drawH - margin * 2) * 0.16);
            ctx.fillStyle = "#f1f5f9";
            ctx.fillRect(drawW - margin - tbW, drawH - margin - tbH, tbW, tbH);
            ctx.strokeRect(drawW - margin - tbW, drawH - margin - tbH, tbW, tbH);
            ctx.fillStyle = "#0f172a";
            ctx.font = "bold 10px Segoe UI";
            ctx.fillText(item.number || "", drawW - margin - tbW + 6, drawH - margin - tbH + 15);
            ctx.font = "9px Segoe UI";
            ctx.fillStyle = "#475569";
            ctx.fillText(item.paper_size || "", drawW - margin - tbW + 6, drawH - margin - 6);
        }

        // Viewports colocados reales
        const vps = item.viewports || [];
        if (vps.length) {
            vps.forEach((vp, i) => {
                const vx = vp.x_pct * drawW;
                const vy = vp.y_pct * drawH;
                const vw = vp.w_pct * drawW;
                const vh = vp.h_pct * drawH;
                ctx.fillStyle = "rgba(0, 0, 255, 0.07)";
                ctx.fillRect(vx, vy, vw, vh);
                ctx.strokeStyle = "rgba(0, 0, 255, 0.55)";
                ctx.lineWidth = 1.2;
                ctx.strokeRect(vx, vy, vw, vh);

                if (vw > 45 && vh > 22) {
                    ctx.fillStyle = "#1e3a8a";
                    ctx.font = "600 10px Segoe UI";
                    ctx.fillText((vp.name || "Vista").slice(0, 24), vx + 5, vy + 14);
                }
            });
        } else {
            ctx.fillStyle = "#64748b";
            ctx.font = "12px Segoe UI";
            ctx.textAlign = "center";
            ctx.fillText(
                item.kind === "view" ? `Vista: ${item.name || ""}` : "Sin Viewports colocados",
                drawW / 2,
                drawH / 2
            );
            ctx.textAlign = "left";
        }
    }

    function clearVisualPreview() {
        document.getElementById("previewMetaCard").innerHTML =
            '<div class="muted-text">Selecciona planos/vistas en Pestaña 1 y formatos en Pestaña 2 para previsualizar.</div>';
        document.getElementById("btnRenderThumbnail").disabled = true;
        const canvas = document.getElementById("sheetPreviewCanvas");
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        document.getElementById("sheetThumbnailImg").classList.add("hidden");
        canvas.classList.remove("hidden");
    }

    function updateProgressUI(pct, text) {
        document.getElementById("progressBarFill").style.width = pct + "%";
        document.getElementById("lblExportPercent").textContent = pct + "%";
        document.getElementById("lblExportStatus").textContent = text;
    }

    function onExportCompleted(result) {
        appState.isExporting = false;
        document.getElementById("btnRunExport").disabled = false;
        appState.reportRows = result.report_rows || [];
        if (result.presets_store) {
            appState.presetsStore = result.presets_store;
            renderPresetsDropdowns();
        }
        const sum = result.summary || {};
        updateProgressUI(
            100,
            `Completado en ${sum.total_duration_s || 0}s — Éxitos: ${sum.success || 0}, Omitidos: ${sum.skipped || 0}, Errores: ${sum.errors || 0}`
        );
        document.getElementById("btnSaveReport").disabled = appState.reportRows.length === 0;
        renderManifestTable(appState.reportRows);

        if (result.auto_report_path) {
            showToast("Exportación finalizada y reporte CSV guardado automáticamente.", "success");
        } else if ((sum.errors || 0) > 0) {
            showToast(`Exportación finalizada con ${sum.errors} errores. Revisa la cola o guarda el reporte.`, "warn");
        } else {
            showToast(`Exportación completada: ${sum.success} archivos generados.`, "success");
        }
    }

    // =========================================================================
    // 9. TAB NAVIGATION & GLOBAL EVENTS
    // =========================================================================
    function switchTab(tabName) {
        appState.activeTab = tabName;
        document.querySelectorAll(".main-tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tabName));
        document.getElementById("paneSelection").classList.toggle("active", tabName === "selection");
        document.getElementById("paneFormat").classList.toggle("active", tabName === "format");
        document.getElementById("paneExport").classList.toggle("active", tabName === "export");

        if (tabName === "export") {
            requestManifestBuild();
        }
    }

    function setViewMode(mode) {
        appState.viewMode = mode;
        document.querySelectorAll("#modeSwitch .seg-btn").forEach(b => b.classList.toggle("active", b.dataset.mode === mode));
        renderSelectionRows();
    }

    function openPromptModal(title, placeholder, defaultVal, onConfirm) {
        let modal = document.getElementById("modalGenericPrompt");
        if (!modal) {
            modal = document.createElement("div");
            modal.id = "modalGenericPrompt";
            modal.className = "modal-backdrop hidden";
            modal.innerHTML = `
                <div class="modal-card">
                    <div class="modal-header">
                        <strong id="lblPromptTitle"></strong>
                        <button class="btn-icon-close" id="btnPromptClose">×</button>
                    </div>
                    <div class="modal-body">
                        <input type="text" id="txtPromptValue" class="input-control input-sm">
                    </div>
                    <div class="modal-footer">
                        <button class="btn btn-secondary btn-sm" id="btnPromptCancel">Cancelar</button>
                        <button class="btn btn-primary btn-sm" id="btnPromptOk">Aceptar</button>
                    </div>
                </div>`;
            document.body.appendChild(modal);
        }
        document.getElementById("lblPromptTitle").textContent = title;
        const inp = document.getElementById("txtPromptValue");
        inp.placeholder = placeholder || "";
        inp.value = defaultVal || "";
        modal.classList.remove("hidden");
        inp.focus();

        const close = () => modal.classList.add("hidden");
        document.getElementById("btnPromptClose").onclick = close;
        document.getElementById("btnPromptCancel").onclick = close;
        document.getElementById("btnPromptOk").onclick = () => {
            const v = inp.value.trim();
            if (!v) return;
            close();
            onConfirm(v);
        };
    }

    function bindEvents() {
        // Tabs
        document.querySelectorAll(".main-tab").forEach(btn => {
            btn.addEventListener("click", () => switchTab(btn.dataset.tab));
        });
        document.getElementById("btnGoToFormat").onclick = () => switchTab("format");
        document.getElementById("btnBackToSelection").onclick = () => switchTab("selection");
        document.getElementById("btnGoToExport").onclick = () => switchTab("export");
        document.getElementById("btnBackToFormat").onclick = () => switchTab("format");

        // Header actions
        document.getElementById("btnRefresh").onclick = () => postToRevit("refresh_data", {});
        document.getElementById("btnClose").onclick = () => postToRevit("close_window", {});

        // Profiles & JSON
        document.getElementById("btnSaveProfile").onclick = () => {
            openPromptModal("Guardar Perfil Completo", "Ej. Entrega_PDF_DWG_Oficina", "", name => {
                postToRevit("save_export_profile", { name: name, config: collectCurrentConfig() });
            });
        };
        document.getElementById("selExportProfile").onchange = function () {
            const name = this.value;
            if (!name) return;
            const prof = (appState.presetsStore.export_profiles || []).find(p => p.name === name);
            if (prof && prof.config) {
                applyConfigToUI(prof.config);
                showToast(`Perfil '${name}' aplicado.`, "success");
            }
        };
        document.getElementById("btnImportJson").onclick = () => postToRevit("import_json_preset", {});
        document.getElementById("btnExportJson").onclick = () => {
            postToRevit("export_json_preset", {
                default_name: "PyExporter_Profile.json",
                data: {
                    config: collectCurrentConfig(),
                    checked_ids: Array.from(appState.checkedIds)
                }
            });
        };

        // Tab 1 Mode & Selection
        document.querySelectorAll("#modeSwitch .seg-btn").forEach(btn => {
            btn.addEventListener("click", () => setViewMode(btn.dataset.mode));
        });
        document.getElementById("chkIncludePlaceholders").onchange = function () {
            appState.includePlaceholders = this.checked;
            renderSelectionRows();
        };
        document.getElementById("btnCheckVisible").onclick = checkAllVisible;
        document.getElementById("btnUncheckAll").onclick = () => {
            appState.checkedIds.clear();
            renderSelectionRows();
            updateAllKpis();
        };
        document.getElementById("btnInvertSelection").onclick = () => {
            getFilteredAndSortedItems().forEach(r => {
                if (appState.checkedIds.has(r.id)) appState.checkedIds.delete(r.id);
                else appState.checkedIds.add(r.id);
            });
            renderSelectionRows();
            updateAllKpis();
        };
        document.getElementById("chkOnlyChecked").onchange = function () {
            toggleOnlyChecked(this.checked);
        };
        document.getElementById("btnClearColumnFilters").onclick = () => {
            appState.onlyChecked = false;
            appState.colTextFilters = {};
            appState.colValueFilters = {};
            updateOnlyCheckedUI();
            renderSelectionHeader();
            renderSelectionRows();
        };

        // Sets
        document.getElementById("btnLoadSet").onclick = loadSelectedSet;
        document.getElementById("btnOpenSaveSetModal").onclick = () => {
            if (!appState.checkedIds.size) {
                showToast("Marca al menos un plano o vista para guardar en el Set.", "warn");
                return;
            }
            document.getElementById("txtSaveSetName").value = "";
            document.getElementById("modalSaveSet").classList.remove("hidden");
        };
        const closeSetModal = () => document.getElementById("modalSaveSet").classList.add("hidden");
        document.getElementById("btnCloseSaveSetModal").onclick = closeSetModal;
        document.getElementById("btnCancelSaveSet").onclick = closeSetModal;
        document.getElementById("btnConfirmSaveSet").onclick = () => {
            const name = document.getElementById("txtSaveSetName").value.trim();
            if (!name) return;
            const target = document.querySelector("input[name='saveSetTarget']:checked").value;
            closeSetModal();
            if (target === "revit") {
                postToRevit("save_revit_set", { name: name, element_ids: Array.from(appState.checkedIds) });
            } else {
                postToRevit("save_json_set", { name: name, items: getSelectedItemsOrdered() });
            }
        };
        document.getElementById("btnDeleteSet").onclick = () => {
            const val = document.getElementById("selSelectionSet").value;
            if (!val) return;
            const idx = val.indexOf("::");
            const src = val.slice(0, idx);
            const name = val.slice(idx + 2);
            if (src === "revit") postToRevit("delete_revit_set", { name: name });
            else postToRevit("delete_json_set", { name: name });
        };

        // + Columns popover
        document.getElementById("btnToggleColumnsMenu").onclick = (e) => {
            e.stopPropagation();
            document.getElementById("columnsMenuPopover").classList.toggle("hidden");
        };
        document.getElementById("txtSearchColumns").oninput = renderColumnsMenu;

        // Naming Studio
        document.getElementById("btnToggleNamingStudio").onclick = function () {
            const body = document.getElementById("namingStudioBody");
            const hidden = body.classList.toggle("hidden");
            this.textContent = hidden ? "▸" : "▾";
        };
        document.getElementById("selTokenSource").onchange = renderTokenParamSelector;
        document.getElementById("btnAddNamingToken").onclick = () => {
            const src = document.getElementById("selTokenSource").value;
            let param;
            if (src === "text") {
                const customInp = document.getElementById("txtTokenCustom");
                param = customInp.value.trim() || "TEXTO";
                customInp.value = "";
            } else {
                param = document.getElementById("selTokenParam").value;
                if (!param) return;
            }
            // Asegurar separador en el último bloque existente si estaba vacío
            if (appState.namingTokens.length > 0 && !appState.namingTokens[appState.namingTokens.length - 1].separator) {
                appState.namingTokens[appState.namingTokens.length - 1].separator = "-";
            }
            const newIdx = appState.namingTokens.length;
            appState.namingTokens.push({
                source: src,
                param: param,
                prefix: "",
                suffix: "",
                separator: "",
                fallback: ""
            });
            renderNamingTokens();
            refreshComputedNamesInTable();
            if (src === "text") {
                const centerEl = document.querySelector(`input[data-token-center-idx='${newIdx}']`);
                if (centerEl) {
                    centerEl.focus();
                    centerEl.select();
                }
            }
        };
        document.getElementById("selNamingPreset").onchange = function () {
            const name = this.value;
            if (!name) return;
            const found = (appState.presetsStore.naming_presets || []).find(p => p.name === name);
            if (found) {
                appState.namingTokens = JSON.parse(JSON.stringify(found.tokens || []));
                renderNamingTokens();
                refreshComputedNamesInTable();
            }
        };
        document.getElementById("btnSaveNamingPreset").onclick = () => {
            openPromptModal("Guardar Fórmula de Nombre", "Ej. Nomenclatura_ISO19650", "", name => {
                postToRevit("save_naming_preset", { name: name, tokens: appState.namingTokens });
            });
        };

        // Tab 2 Format toggles
        ["chkPdfEnabled", "chkDwgEnabled", "chkDxfEnabled", "chkImgEnabled"].forEach(id => {
            document.getElementById(id).addEventListener("change", updateAllKpis);
        });

        document.getElementById("selCadUnits").addEventListener("change", updateCadLayoutInfoBox);

        // Tab 3 Combine PDF & live manifest rebuild
        document.getElementById("chkExportCombinePdf").addEventListener("change", function () {
            if (this.checked && !document.getElementById("chkPdfEnabled").checked) {
                document.getElementById("chkPdfEnabled").checked = true;
                showToast("Formato PDF activado para generar el archivo único combinado.", "info");
            }
            updateAllKpis();
            requestManifestBuild();
        });
        document.getElementById("txtExportCombinedName").addEventListener("change", requestManifestBuild);

        // Tab 3 Export actions
        document.getElementById("btnBrowseFolder").onclick = () => {
            postToRevit("browse_folder", { current_dir: document.getElementById("txtOutputDir").value });
        };
        document.getElementById("selRecentPaths").onchange = function () {
            if (this.value) {
                document.getElementById("txtOutputDir").value = this.value;
                requestManifestBuild();
            }
        };
        ["txtOutputDir", "chkSubfolderByFormat", "selSubfolderParam", "selOverwritePolicy"].forEach(id => {
            document.getElementById(id).addEventListener("change", requestManifestBuild);
        });
        document.getElementById("btnRefreshManifest").onclick = requestManifestBuild;

        document.getElementById("btnRenderThumbnail").onclick = function () {
            const elId = Number(this.dataset.elementId || 0);
            if (!elId) return;
            if (appState.thumbnailCache[elId]) {
                displayThumbnailOrCanvas(elId, true);
                return;
            }
            document.getElementById("previewLoader").classList.remove("hidden");
            postToRevit("render_preview_thumbnail", { element_id: elId });
        };

        document.getElementById("btnOpenFolder").onclick = () => {
            postToRevit("open_folder", { path: document.getElementById("txtOutputDir").value });
        };
        document.getElementById("btnSaveReport").onclick = () => {
            postToRevit("save_report", {
                report_rows: appState.reportRows,
                output_dir: document.getElementById("txtOutputDir").value
            });
        };
        document.getElementById("btnRunExport").onclick = () => {
            if (appState.isExporting) return;
            const selectedItems = getSelectedItemsOrdered();
            const cfg = collectCurrentConfig();
            const anyFmt = cfg.formats.pdf.enabled || cfg.formats.dwg.enabled || cfg.formats.dxf.enabled || cfg.formats.img.enabled;
            if (!selectedItems.length || !anyFmt) {
                showToast("Selecciona al menos un plano/vista y un formato activo.", "warn");
                return;
            }
            appState.isExporting = true;
            document.getElementById("btnRunExport").disabled = true;
            updateProgressUI(2, "Iniciando exportación por lotes en Revit...");
            postToRevit("run_export", {
                selected_items: selectedItems,
                config: cfg
            });
        };

        // Close popovers on outside click
        document.addEventListener("click", (e) => {
            const colMenu = document.getElementById("columnsMenuPopover");
            if (!colMenu.contains(e.target) && e.target.id !== "btnToggleColumnsMenu") {
                colMenu.classList.add("hidden");
            }
            const colFilterPop = document.getElementById("colFilterPopover");
            if (!colFilterPop.contains(e.target) && !e.target.classList.contains("th-filter-btn")) {
                colFilterPop.classList.add("hidden");
                appState.activePopoverCol = null;
            }
        });

        document.getElementById("btnClearThisColFilter").onclick = () => {
            if (appState.activePopoverCol) {
                delete appState.colValueFilters[appState.activePopoverCol];
                document.getElementById("colFilterPopover").classList.add("hidden");
                appState.activePopoverCol = null;
                updateHeaderFilterHighlights();
                renderSelectionRows();
            }
        };

        initSplitResizer();
    }

    function initSplitResizer() {
        const resizer = document.getElementById("exportSplitResizer");
        const leftPanel = document.getElementById("manifestPanel");
        const rightPanel = document.getElementById("previewPanel");
        let dragging = false;

        resizer.addEventListener("mousedown", () => { dragging = true; });
        document.addEventListener("mousemove", (e) => {
            if (!dragging) return;
            const wsRect = document.getElementById("exportSplitWorkspace").getBoundingClientRect();
            const pct = Math.max(30, Math.min(75, ((e.clientX - wsRect.left) / wsRect.width) * 100));
            leftPanel.style.flex = `0 0 ${pct}%`;
            rightPanel.style.flex = `1`;
        });
        document.addEventListener("mouseup", () => { dragging = false; });
    }

    // =========================================================================
    // 10. STANDALONE PREVIEW FALLBACK (PARA PRUEBAS SIN REVIT)
    // =========================================================================
    function handleStandaloneFallback(action, payload) {
        if (action === "build_manifest") {
            const items = payload.selected_items || [];
            const cfg = payload.config || {};
            const outDir = (cfg.export && cfg.export.output_dir) || "C:\\Exports";
            const tasks = [];
            const fmts = ["pdf", "dwg", "dxf", "img"].filter(f => cfg.formats[f] && cfg.formats[f].enabled);
            items.forEach(it => {
                const base = computeCustomNameJS(it);
                fmts.forEach(f => {
                    const ext = f === "img" ? ".png" : "." + f;
                    const dir = cfg.export && cfg.export.subfolder_by_format ? `${outDir}\\${f.toUpperCase()}` : outDir;
                    tasks.push({
                        task_id: f + "_" + it.id,
                        element_id: it.id,
                        number: it.number,
                        element_name: it.name,
                        paper_label: it.paper_label,
                        format: f.toUpperCase(),
                        full_path: `${dir}\\${base}${ext}`,
                        warnings: [],
                        has_warning: false,
                        item_meta: it
                    });
                });
            });
            applyBuiltManifest({ tasks: tasks, summary: { warnings_count: 0 } });
        } else {
            showToast("Vista previa sin Revit: " + action, "info");
        }
    }

    function loadMockDataForStandaloneTest() {
        loadModelData({
            doc_title: "Demo_Edificio_Hospital.rvt",
            revit_version: "2024",
            default_export_dir: "C:\\BIM_Exports\\Proyecto_Demo",
            project_info: { "Project Number": "PRJ-042", "Project Name": "Centro Médico Sur" },
            element_params: ["Sheet Number", "Sheet Name", "Current Revision", "Discipline", "Drawn By"],
            project_params: ["Project Number", "Project Name"],
            suggested_params: { sheet: ["Sheet Number", "Sheet Name", "Current Revision", "Discipline"], view: ["View Name"], project: ["Project Number"] },
            revit_sets: [{ id: 1, name: "Entrega_Basica", count: 2, element_ids: [101, 102] }],
            dwg_setups: ["ISO_13567_Oficina", "<in-session export setup>"],
            items: [
                {
                    id: 101, kind: "sheet", number: "A-101", name: "Planta Baja General",
                    discipline: "Arquitectura", revision: "02", paper_size: "A1",
                    paper_label: "A1 (841 x 594 mm)", width_mm: 841, height_mm: 594, orientation: "Landscape",
                    titleblock_name: "Caratula_A1 : Horizontal",
                    viewports: [
                        { id: 1, name: "Planta Baja", view_type: "FloorPlan", x_pct: 0.06, y_pct: 0.08, w_pct: 0.62, h_pct: 0.80 },
                        { id: 2, name: "Detalle Acceso", view_type: "DraftingView", x_pct: 0.72, y_pct: 0.08, w_pct: 0.22, h_pct: 0.45 }
                    ],
                    params: { "Sheet Number": "A-101", "Sheet Name": "Planta Baja General", "Current Revision": "02", "Discipline": "Arquitectura" }
                },
                {
                    id: 102, kind: "sheet", number: "E-201", name: "Cimentación Sector A",
                    discipline: "Estructura", revision: "01", paper_size: "A0",
                    paper_label: "A0 (1189 x 841 mm)", width_mm: 1189, height_mm: 841, orientation: "Landscape",
                    titleblock_name: "Caratula_A0 : Horizontal",
                    viewports: [{ id: 3, name: "Cimentación", view_type: "FloorPlan", x_pct: 0.08, y_pct: 0.1, w_pct: 0.68, h_pct: 0.78 }],
                    params: { "Sheet Number": "E-201", "Sheet Name": "Cimentación Sector A", "Current Revision": "01", "Discipline": "Estructura" }
                },
                {
                    id: 201, kind: "view", number: "FloorPlan", name: "Planta Nivel 01 - Trabajo",
                    discipline: "Arquitectura", revision: "", paper_size: "Vista",
                    paper_label: "Vista (1:100)", width_mm: 0, height_mm: 0, orientation: "Landscape",
                    viewports: [],
                    params: { "View Name": "Planta Nivel 01 - Trabajo", "View Type": "FloorPlan", "Discipline": "Arquitectura" }
                }
            ]
        });
    }

    function showToast(msg, type) {
        const cont = document.getElementById("toastContainer");
        const el = document.createElement("div");
        el.className = "toast " + (type || "info");
        el.textContent = msg;
        cont.appendChild(el);
        setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 4200);
    }

    function escapeHtml(str) {
        return String(str || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    document.addEventListener("DOMContentLoaded", function () {
        bindEvents();
        initBridgeListener();
    });
})();
