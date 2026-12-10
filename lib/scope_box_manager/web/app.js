/* -*- coding: utf-8 -*-
 * Frontend Application for Scope Box Manager (WebView2 + pyRevit)
 * - Sin iconos, diseño limpio con acento RGB(0, 0, 255)
 * - Anchos y altos de todos los paneles ajustables por arrastre
 * - Edición directa estilo Excel en el listado (selección múltiple, Supr, escribir, Ctrl+C/V)
 * - Cambio de Workset individual o en lote directamente en la tabla
 * - Previsualización espacial 3D/2D con geometría real del edificio, niveles y rejillas
 */

(function () {
    "use strict";

    // =========================================================================
    // 1. STATE
    // =========================================================================
    const appState = {
        docTitle: "",
        isWorkshared: false,
        worksets: [],           // [{id, name}]
        scopeBoxes: [],         // Datos originales desde Revit
        levels: [],
        grids: [],
        assignableViews: [],

        // Staging state
        pendingRenames: {},     // id -> newName ("" si se borró en modo Excel)
        pendingWorksets: {},    // id -> newWorksetId
        pendingDeletes: new Set(),
        pendingViewAssigns: {}, // scope_box_id -> Set(view_ids)

        // Selection & UI Filters
        checkedIds: new Set(),
        focusedId: null,
        searchText: "",
        filterWorkset: "__ALL__",
        onlyOrphans: false,
        onlyModified: false,
        sortField: "name",
        sortAsc: true,

        // Excel-style Grid Selection ("name" | "workset")
        renderedRows: [],
        selectedCells: new Set(), // Set of "id:col"
        activeCell: null,         // { id, col }
        anchorCell: null,         // { id, col }
        isDraggingCells: false,
        editingRowId: null,

        // Preview options
        previewOptions: {
            showLevels: true,
            showGrids: true,
            showLabels: true,
            selectedOnly: false
        },
        preview3d: null,

        // Modal assign views
        modalTargetSbId: null,
        modalSelectedViewIds: new Set()
    };

    // =========================================================================
    // 2. WEBVIEW2 BRIDGE
    // =========================================================================
    function postToRevit(action, payload) {
        const message = { action: action, payload: payload || {} };
        if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage(message);
        } else {
            showToast("Modo vista previa sin Revit: " + action, "warn");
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
        } else if (action === "changes_applied") {
            const stats = payload.stats || {};
            loadModelData(payload.data || {});
            const parts = [];
            if (stats.renamed) parts.push(stats.renamed + " renombradas");
            if (stats.worksets_updated) parts.push(stats.worksets_updated + " worksets");
            if (stats.views_assigned) parts.push(stats.views_assigned + " vistas asignadas");
            if (stats.deleted) parts.push(stats.deleted + " eliminadas");
            const summary = parts.length ? parts.join(", ") : "Cambios aplicados";
            showToast("Revit actualizado: " + summary + ".", "success");
            if (stats.errors && stats.errors.length) {
                showToast(stats.errors[0], "error");
            }
        } else if (action === "view_3d_created") {
            showToast(
                "Vista 3D '" + payload.view_name + "' creada (" + payload.count + " Scope Boxes aisladas).",
                "success"
            );
        } else if (action === "toast") {
            showToast(payload.message || "", payload.type || "info");
        }
    }

    function loadModelData(data) {
        appState.docTitle = data.doc_title || "Modelo Revit";
        appState.isWorkshared = !!data.is_workshared;
        appState.worksets = data.worksets || [];
        appState.scopeBoxes = data.scope_boxes || [];
        appState.levels = data.levels || [];
        appState.grids = data.grids || [];
        appState.assignableViews = data.assignable_views || [];

        clearPendingChanges(false);

        const validIds = new Set(appState.scopeBoxes.map(sb => sb.id));
        if (!validIds.has(appState.focusedId)) {
            appState.focusedId = appState.scopeBoxes.length ? appState.scopeBoxes[0].id : null;
        }
        appState.checkedIds = new Set([...appState.checkedIds].filter(id => validIds.has(id)));
        appState.selectedCells.clear();
        appState.activeCell = null;
        appState.anchorCell = null;
        appState.editingRowId = null;

        updateHeaderAndDropdowns();
        renderAll();
        if (appState.preview3d) {
            appState.preview3d.fitView();
        }
    }

    // =========================================================================
    // 3. RESIZERS (AJUSTE DE ANCHOS Y ALTOS DE PANELES Y COLUMNAS)
    // =========================================================================
    function initResizers() {
        const vRes = document.getElementById("mainVerticalResizer");
        const leftPane = document.getElementById("leftPane");
        const splitCont = document.getElementById("mainSplitContainer");

        vRes.addEventListener("mousedown", function (e) {
            e.preventDefault();
            vRes.classList.add("resizing");
            const rect = splitCont.getBoundingClientRect();

            function onMove(ev) {
                let newW = ev.clientX - rect.left;
                const minW = 320;
                const maxW = rect.width - 330;
                if (newW < minW) newW = minW;
                if (newW > maxW) newW = maxW;
                leftPane.style.width = newW + "px";
                if (appState.preview3d) appState.preview3d.resize();
            }

            function onUp() {
                vRes.classList.remove("resizing");
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
            }
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        });

        const pHRes = document.getElementById("previewHorizontalResizer");
        const previewPane = document.getElementById("previewPane");
        const rightPane = document.getElementById("rightPane");

        pHRes.addEventListener("mousedown", function (e) {
            e.preventDefault();
            pHRes.classList.add("resizing");
            const rect = rightPane.getBoundingClientRect();

            function onMove(ev) {
                let newH = ev.clientY - rect.top;
                const minH = 180;
                const maxH = rect.height - 150;
                if (newH < minH) newH = minH;
                if (newH > maxH) newH = maxH;
                previewPane.style.height = newH + "px";
                if (appState.preview3d) appState.preview3d.resize();
            }

            function onUp() {
                pHRes.classList.remove("resizing");
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
            }
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        });

        const topRes = document.getElementById("topToolsResizer");
        const topPanel = document.getElementById("topToolsPanel");

        topRes.addEventListener("mousedown", function (e) {
            e.preventDefault();
            topRes.classList.add("resizing");
            const startY = e.clientY;
            const startH = topPanel.getBoundingClientRect().height;

            function onMove(ev) {
                let newH = startH + (ev.clientY - startY);
                if (newH < 40) newH = 40;
                if (newH > 180) newH = 180;
                topPanel.style.height = newH + "px";
                if (appState.preview3d) appState.preview3d.resize();
            }

            function onUp() {
                topRes.classList.remove("resizing");
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
            }
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        });

        document.querySelectorAll("#scopeTable thead .col-resizer").forEach(function (handle) {
            handle.addEventListener("mousedown", function (e) {
                e.stopPropagation();
                e.preventDefault();
                const th = handle.parentElement;
                const startX = e.clientX;
                const startW = th.getBoundingClientRect().width;

                function onMove(ev) {
                    const nw = Math.max(55, startW + (ev.clientX - startX));
                    th.style.width = nw + "px";
                }
                function onUp() {
                    window.removeEventListener("mousemove", onMove);
                    window.removeEventListener("mouseup", onUp);
                }
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
            });
        });
    }

    // =========================================================================
    // 4. HELPERS DE ESTADO Y FILTRADO
    // =========================================================================
    function getEffectiveName(sb) {
        return appState.pendingRenames[sb.id] !== undefined ? appState.pendingRenames[sb.id] : sb.name;
    }

    function getEffectiveWorksetId(sb) {
        return appState.pendingWorksets[sb.id] !== undefined ? appState.pendingWorksets[sb.id] : sb.workset_id;
    }

    function getWorksetNameById(wsId, fallback) {
        const found = appState.worksets.find(w => w.id === wsId);
        return found ? found.name : (fallback || "N/A");
    }

    function isRowModified(sb) {
        return (
            appState.pendingRenames[sb.id] !== undefined ||
            appState.pendingWorksets[sb.id] !== undefined ||
            appState.pendingDeletes.has(sb.id) ||
            (appState.pendingViewAssigns[sb.id] && appState.pendingViewAssigns[sb.id].size > 0)
        );
    }

    function getFilteredSortedBoxes() {
        const search = appState.searchText.trim().toLowerCase();
        const wsFilter = appState.filterWorkset;

        const filtered = appState.scopeBoxes.filter(sb => {
            const effName = getEffectiveName(sb);
            const effWsId = getEffectiveWorksetId(sb);

            if (search) {
                const matchName = effName.toLowerCase().includes(search);
                const matchId = String(sb.id).includes(search);
                if (!matchName && !matchId) return false;
            }
            if (wsFilter !== "__ALL__" && String(effWsId) !== String(wsFilter)) {
                return false;
            }
            if (appState.onlyOrphans && !sb.is_orphan) {
                return false;
            }
            if (appState.onlyModified && !isRowModified(sb)) {
                return false;
            }
            return true;
        });

        const field = appState.sortField;
        const dir = appState.sortAsc ? 1 : -1;

        filtered.sort((a, b) => {
            let va, vb;
            if (field === "name") {
                va = getEffectiveName(a).toLowerCase();
                vb = getEffectiveName(b).toLowerCase();
            } else if (field === "workset_name") {
                va = getWorksetNameById(getEffectiveWorksetId(a), a.workset_name).toLowerCase();
                vb = getWorksetNameById(getEffectiveWorksetId(b), b.workset_name).toLowerCase();
            } else if (field === "dimensions") {
                const ga = a.geometry || {};
                const gb = b.geometry || {};
                va = (ga.width || 0) * (ga.depth || 0) * (ga.height || 0);
                vb = (gb.width || 0) * (gb.depth || 0) * (gb.height || 0);
            } else {
                va = a[field];
                vb = b[field];
            }
            if (va < vb) return -1 * dir;
            if (va > vb) return 1 * dir;
            return 0;
        });

        return filtered;
    }

    function countPendingChanges() {
        let count = Object.keys(appState.pendingRenames).length
            + Object.keys(appState.pendingWorksets).length
            + appState.pendingDeletes.size;
        Object.keys(appState.pendingViewAssigns).forEach(k => {
            if (appState.pendingViewAssigns[k].size > 0) count += 1;
        });
        return count;
    }

    function clearPendingChanges(shouldRender) {
        appState.pendingRenames = {};
        appState.pendingWorksets = {};
        appState.pendingDeletes = new Set();
        appState.pendingViewAssigns = {};
        if (shouldRender !== false) renderAll();
    }

    function cellKey(id, col) {
        return id + ":" + col;
    }

    function selectCellRange(anchor, focus) {
        const rows = appState.renderedRows;
        const idxA = rows.findIndex(r => r.id === anchor.id);
        const idxB = rows.findIndex(r => r.id === focus.id);
        if (idxA === -1 || idxB === -1) return;

        const rMin = Math.min(idxA, idxB);
        const rMax = Math.max(idxA, idxB);
        const cols = ["name", "workset"];
        const cA = cols.indexOf(anchor.col);
        const cB = cols.indexOf(focus.col);
        const cMin = Math.min(cA, cB);
        const cMax = Math.max(cA, cB);

        appState.selectedCells.clear();
        for (let r = rMin; r <= rMax; r++) {
            for (let c = cMin; c <= cMax; c++) {
                appState.selectedCells.add(cellKey(rows[r].id, cols[c]));
            }
        }
    }

    // =========================================================================
    // 5. RENDERING
    // =========================================================================
    function updateHeaderAndDropdowns() {
        const wsStatus = appState.isWorkshared ? "Workshared" : "Modelo Local";
        document.getElementById("lblModelInfo").textContent = appState.docTitle + " · " + wsStatus;

        const selFilter = document.getElementById("selFilterWorkset");
        selFilter.innerHTML = '<option value="__ALL__">Todos los Worksets</option>';

        if (appState.isWorkshared && appState.worksets.length) {
            appState.worksets.forEach(ws => {
                const opt1 = document.createElement("option");
                opt1.value = String(ws.id);
                opt1.textContent = ws.name;
                selFilter.appendChild(opt1);
            });
        }
    }

    function renderAll() {
        renderKPIs();
        renderTable();
        renderInspector();
        renderPreview3D();
        renderFooterState();
        updateTopActionButtons();
    }

    function updateTopActionButtons() {
        const btnAssign = document.getElementById("btnAssignViews");
        const hasTarget = appState.focusedId !== null || appState.checkedIds.size > 0;
        btnAssign.disabled = !hasTarget;
    }

    function renderKPIs() {
        const total = appState.scopeBoxes.length;
        const orphans = appState.scopeBoxes.filter(sb => sb.is_orphan).length;
        document.getElementById("kpiTotal").textContent = total;
        document.getElementById("kpiUsed").textContent = total - orphans;
        document.getElementById("kpiOrphan").textContent = orphans;
        document.getElementById("kpiSelected").textContent = appState.checkedIds.size;
    }

    function updateSelectionVisuals() {
        const tbody = document.getElementById("scopeTableBody");
        const trs = tbody.querySelectorAll("tr[data-id]");
        trs.forEach(tr => {
            const id = parseInt(tr.dataset.id, 10);
            tr.classList.toggle("row-focused", appState.focusedId === id);
            const tdName = tr.querySelector("td[data-col='name']");
            const tdWs = tr.querySelector("td[data-col='workset']");
            if (tdName) tdName.classList.toggle("cell-selected", appState.selectedCells.has(cellKey(id, "name")));
            if (tdWs) tdWs.classList.toggle("cell-selected", appState.selectedCells.has(cellKey(id, "workset")));
        });
    }

    function renderTable() {
        const tbody = document.getElementById("scopeTableBody");
        const rows = getFilteredSortedBoxes();
        appState.renderedRows = rows;
        document.getElementById("lblVisibleCount").textContent = rows.length + " / " + appState.scopeBoxes.length;

        tbody.innerHTML = "";

        if (rows.length === 0) {
            const tr = document.createElement("tr");
            const td = document.createElement("td");
            td.colSpan = 6;
            td.style.padding = "22px";
            td.style.textAlign = "center";
            td.style.color = "#64748b";
            td.textContent = appState.scopeBoxes.length === 0
                ? "No hay Scope Boxes creadas en este modelo."
                : "Ninguna Scope Box coincide con los filtros actuales.";
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }

        rows.forEach((sb, rowIdx) => {
            const tr = document.createElement("tr");
            tr.dataset.id = String(sb.id);
            const isDeleted = appState.pendingDeletes.has(sb.id);
            const isFocused = appState.focusedId === sb.id;
            const isChecked = appState.checkedIds.has(sb.id);

            if (isFocused) tr.classList.add("row-focused");
            if (isDeleted) tr.classList.add("row-deleted");

            // 1. Checkbox
            const tdCheck = document.createElement("td");
            tdCheck.className = "cell-center";
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.checked = isChecked;
            chk.addEventListener("click", function (e) {
                e.stopPropagation();
                if (chk.checked) appState.checkedIds.add(sb.id);
                else appState.checkedIds.delete(sb.id);
                renderKPIs();
                renderPreview3D();
                renderFooterState();
                updateTopActionButtons();
            });
            tdCheck.appendChild(chk);
            tr.appendChild(tdCheck);

            // 2. Nombre (Selección estilo Excel + Edición directa sin destruir DOM en mousedown)
            const tdName = document.createElement("td");
            tdName.dataset.col = "name";
            const effName = getEffectiveName(sb);
            const isRenamed = appState.pendingRenames[sb.id] !== undefined && effName !== sb.name;
            const isEmptyErr = appState.pendingRenames[sb.id] === "";

            if (appState.selectedCells.has(cellKey(sb.id, "name"))) {
                tdName.classList.add("cell-selected");
            }
            if (isEmptyErr) {
                tdName.classList.add("cell-empty-error");
                tdName.textContent = "(vacío)";
                tdName.title = "Escribe o pega un nombre válido (original: " + sb.name + ")";
            } else {
                tdName.textContent = effName;
                if (isRenamed) {
                    tdName.classList.add("cell-modified");
                    tdName.title = "Original: " + sb.name;
                }
            }

            tdName.addEventListener("mousedown", function (e) {
                if (e.button !== 0 || appState.editingRowId === sb.id) return;
                document.getElementById("tableContainer").focus();

                if (e.shiftKey && appState.anchorCell) {
                    appState.activeCell = { id: sb.id, col: "name" };
                    selectCellRange(appState.anchorCell, appState.activeCell);
                } else if (e.ctrlKey || e.metaKey) {
                    const k = cellKey(sb.id, "name");
                    if (appState.selectedCells.has(k)) appState.selectedCells.delete(k);
                    else appState.selectedCells.add(k);
                    appState.activeCell = { id: sb.id, col: "name" };
                    appState.anchorCell = { id: sb.id, col: "name" };
                } else {
                    appState.selectedCells.clear();
                    appState.selectedCells.add(cellKey(sb.id, "name"));
                    appState.activeCell = { id: sb.id, col: "name" };
                    appState.anchorCell = { id: sb.id, col: "name" };
                    appState.isDraggingCells = true;
                }
                appState.focusedId = sb.id;
                updateSelectionVisuals();
                renderInspector();
                renderPreview3D();
                updateTopActionButtons();
            });

            tdName.addEventListener("mouseenter", function () {
                if (!appState.isDraggingCells || !appState.anchorCell) return;
                appState.activeCell = { id: sb.id, col: "name" };
                selectCellRange(appState.anchorCell, appState.activeCell);
                updateSelectionVisuals();
            });

            tdName.addEventListener("dblclick", function (e) {
                e.stopPropagation();
                if (!isDeleted) startInlineNameEdit(sb, rowIdx, null);
            });
            tr.appendChild(tdName);

            // 3. Workset (Individual o Lote directamente en el listado)
            const tdWs = document.createElement("td");
            tdWs.dataset.col = "workset";
            const effWsId = getEffectiveWorksetId(sb);
            const isWsChanged = appState.pendingWorksets[sb.id] !== undefined && effWsId !== sb.workset_id;

            if (appState.selectedCells.has(cellKey(sb.id, "workset"))) {
                tdWs.classList.add("cell-selected");
            }

            tdWs.addEventListener("mousedown", function (e) {
                if (e.target.tagName === "SELECT") return;
                if (e.button !== 0) return;
                document.getElementById("tableContainer").focus();
                if (e.shiftKey && appState.anchorCell) {
                    appState.activeCell = { id: sb.id, col: "workset" };
                    selectCellRange(appState.anchorCell, appState.activeCell);
                } else {
                    appState.selectedCells.clear();
                    appState.selectedCells.add(cellKey(sb.id, "workset"));
                    appState.activeCell = { id: sb.id, col: "workset" };
                    appState.anchorCell = { id: sb.id, col: "workset" };
                    appState.isDraggingCells = true;
                }
                appState.focusedId = sb.id;
                updateSelectionVisuals();
                renderInspector();
                renderPreview3D();
                updateTopActionButtons();
            });

            tdWs.addEventListener("mouseenter", function () {
                if (!appState.isDraggingCells || !appState.anchorCell) return;
                appState.activeCell = { id: sb.id, col: "workset" };
                selectCellRange(appState.anchorCell, appState.activeCell);
                updateSelectionVisuals();
            });

            if (appState.isWorkshared && appState.worksets.length) {
                const sel = document.createElement("select");
                sel.className = "inline-ws-select" + (isWsChanged ? " modified" : "");
                appState.worksets.forEach(ws => {
                    const opt = document.createElement("option");
                    opt.value = String(ws.id);
                    opt.textContent = ws.name;
                    if (ws.id === effWsId) opt.selected = true;
                    sel.appendChild(opt);
                });
                sel.addEventListener("click", function (e) { e.stopPropagation(); });
                sel.addEventListener("change", function () {
                    const newWsId = parseInt(sel.value, 10);
                    // Aplicar en lote si esta fila pertenece a filas marcadas (checkbox) o celdas Workset seleccionadas
                    const batchTargets = new Set([sb.id]);
                    if (appState.checkedIds.has(sb.id) && appState.checkedIds.size > 1) {
                        appState.checkedIds.forEach(id => batchTargets.add(id));
                    }
                    if (appState.selectedCells.has(cellKey(sb.id, "workset"))) {
                        appState.selectedCells.forEach(k => {
                            const parts = k.split(":");
                            if (parts[1] === "workset") batchTargets.add(parseInt(parts[0], 10));
                        });
                    }

                    let changedCount = 0;
                    batchTargets.forEach(targetId => {
                        const targetSb = appState.scopeBoxes.find(x => x.id === targetId);
                        if (!targetSb || appState.pendingDeletes.has(targetId)) return;
                        if (newWsId === targetSb.workset_id) delete appState.pendingWorksets[targetId];
                        else appState.pendingWorksets[targetId] = newWsId;
                        changedCount += 1;
                    });
                    renderAll();
                    if (changedCount > 1) {
                        showToast("Workset actualizado en lote para " + changedCount + " Scope Boxes.", "info");
                    }
                });
                tdWs.appendChild(sel);
            } else {
                tdWs.textContent = sb.workset_name || "Local";
            }
            tr.appendChild(tdWs);

            // 4. ID (clic para copiar)
            const tdId = document.createElement("td");
            tdId.className = "cell-id";
            tdId.textContent = String(sb.id);
            tdId.title = "Clic para copiar Element ID";
            tdId.addEventListener("click", function (e) {
                e.stopPropagation();
                if (navigator.clipboard) {
                    navigator.clipboard.writeText(String(sb.id));
                    showToast("ID " + sb.id + " copiado al portapapeles.", "info");
                }
            });
            tr.appendChild(tdId);

            // 5. Dimensiones (m)
            const g = sb.geometry || {};
            const tdDim = document.createElement("td");
            tdDim.textContent = (g.width || 0) + " × " + (g.depth || 0) + " × " + (g.height || 0);
            tdDim.title = "Z: " + (g.z_min || 0) + " m a " + (g.z_max || 0) + " m | Ángulo: " + (g.angle_deg || 0) + "°";
            tr.appendChild(tdDim);

            // 6. Uso
            const tdUsage = document.createElement("td");
            const badge = document.createElement("span");
            if (isDeleted) {
                badge.className = "usage-badge deleted-tag";
                badge.textContent = "Eliminar";
            } else if (sb.is_orphan) {
                badge.className = "usage-badge orphan";
                badge.textContent = "Huérfana";
            } else {
                badge.className = "usage-badge";
                badge.textContent = sb.views.length + "V · " + sb.grids.length + "R · " + sb.levels.length + "N";
            }
            tdUsage.appendChild(badge);
            tr.appendChild(tdUsage);

            tr.addEventListener("click", function () {
                appState.focusedId = sb.id;
                updateSelectionVisuals();
                renderInspector();
                renderPreview3D();
                updateTopActionButtons();
            });

            tbody.appendChild(tr);

            // Si esta fila está en modo edición inline ahora mismo, montar el input
            if (appState.editingRowId === sb.id) {
                mountInlineInput(tdName, sb, rowIdx, appState._pendingInitialChar);
                appState._pendingInitialChar = null;
            }
        });

        const allVisibleChecked = rows.length > 0 && rows.every(r => appState.checkedIds.has(r.id));
        document.getElementById("chkHeaderAll").checked = allVisibleChecked;
    }

    function startInlineNameEdit(sb, rowIdx, initialChar) {
        if (appState.pendingDeletes.has(sb.id)) return;
        appState.editingRowId = sb.id;
        appState._pendingInitialChar = initialChar;
        renderTable();
    }

    function mountInlineInput(td, sb, rowIdx, initialChar) {
        const currentVal = initialChar !== null && initialChar !== undefined ? initialChar : getEffectiveName(sb);
        td.textContent = "";
        td.classList.remove("cell-empty-error");
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "inline-name-input";
        inp.value = currentVal;
        td.appendChild(inp);
        inp.focus();
        if (initialChar !== null && initialChar !== undefined) {
            inp.setSelectionRange(inp.value.length, inp.value.length);
        } else {
            inp.select();
        }

        let finished = false;
        function commit(moveNext) {
            if (finished) return;
            finished = true;
            const val = inp.value.trim();
            appState.editingRowId = null;

            if (val === "") {
                appState.pendingRenames[sb.id] = "";
            } else if (val !== sb.name) {
                appState.pendingRenames[sb.id] = val;
            } else {
                delete appState.pendingRenames[sb.id];
            }

            if (moveNext && rowIdx + 1 < appState.renderedRows.length) {
                const nextRow = appState.renderedRows[rowIdx + 1];
                appState.focusedId = nextRow.id;
                appState.activeCell = { id: nextRow.id, col: "name" };
                appState.anchorCell = { id: nextRow.id, col: "name" };
                appState.selectedCells.clear();
                appState.selectedCells.add(cellKey(nextRow.id, "name"));
            }

            renderAll();
            document.getElementById("tableContainer").focus();
        }

        inp.addEventListener("blur", () => commit(false));
        inp.addEventListener("keydown", function (e) {
            e.stopPropagation();
            if (e.key === "Enter") {
                e.preventDefault();
                commit(true);
            } else if (e.key === "Tab") {
                e.preventDefault();
                commit(true);
            } else if (e.key === "Escape") {
                finished = true;
                appState.editingRowId = null;
                renderTable();
                document.getElementById("tableContainer").focus();
            }
        });
    }

    function renderInspector() {
        const body = document.getElementById("inspectorBody");
        const titleEl = document.getElementById("lblInspectorTitle");
        const btnAlign = document.getElementById("btnAlignSectionBox");

        const sb = appState.scopeBoxes.find(x => x.id === appState.focusedId);
        if (!sb) {
            titleEl.textContent = "Inspector de Scope Box";
            btnAlign.disabled = true;
            body.innerHTML = '<div class="empty-inspector">Selecciona una Scope Box en la tabla o en el visor 3D para inspeccionar su geometría, niveles que atraviesa y vistas dependientes.</div>';
            return;
        }

        const effName = getEffectiveName(sb) || "(vacío)";
        const effWs = getWorksetNameById(getEffectiveWorksetId(sb), sb.workset_name);
        const g = sb.geometry || {};

        titleEl.textContent = "Inspector: " + effName + " (ID " + sb.id + ")";
        btnAlign.disabled = false;

        let html = "";
        html += '<div class="insp-metrics">';
        html += '<div class="insp-metric-card"><div class="insp-metric-label">Dimensiones (m)</div><div class="insp-metric-val">' + (g.width || 0) + ' × ' + (g.depth || 0) + ' × ' + (g.height || 0) + '</div></div>';
        html += '<div class="insp-metric-card"><div class="insp-metric-label">Cotas Z (Min / Max)</div><div class="insp-metric-val">' + (g.z_min || 0) + ' m / ' + (g.z_max || 0) + ' m</div></div>';
        html += '<div class="insp-metric-card"><div class="insp-metric-label">Rotación XY</div><div class="insp-metric-val">' + (g.angle_deg || 0) + '°</div></div>';
        html += '<div class="insp-metric-card"><div class="insp-metric-label">Workset</div><div class="insp-metric-val">' + escapeHtml(effWs) + '</div></div>';
        html += '</div>';

        html += '<div class="insp-section">';
        html += '<div class="insp-section-title">Niveles que atraviesa por elevación (' + (sb.intersected_levels || []).length + ')</div>';
        html += '<div class="dep-chips">';
        if (sb.intersected_levels && sb.intersected_levels.length) {
            sb.intersected_levels.forEach(l => {
                html += '<span class="dep-chip">' + escapeHtml(l.name) + ' (' + l.elevation + ' m)</span>';
            });
        } else {
            html += '<span class="dep-chip">No intersecta ningún nivel</span>';
        }
        html += '</div></div>';

        const stagedViews = appState.pendingViewAssigns[sb.id] ? Array.from(appState.pendingViewAssigns[sb.id]) : [];
        html += '<div class="insp-section">';
        html += '<div class="insp-section-title">Vistas vinculadas (' + sb.views.length + (stagedViews.length ? ' + ' + stagedViews.length + ' pendientes' : '') + ')</div>';
        html += '<div class="dep-chips">';
        if (sb.views.length || stagedViews.length) {
            sb.views.forEach(v => {
                html += '<span class="dep-chip">' + escapeHtml(v.name) + ' [' + escapeHtml(v.view_type) + ']</span>';
            });
            stagedViews.forEach(vid => {
                const vObj = appState.assignableViews.find(av => av.id === vid);
                if (vObj) {
                    html += '<span class="dep-chip dep-chip-accent">+ ' + escapeHtml(vObj.name) + '</span>';
                }
            });
        } else {
            html += '<span class="dep-chip">Ninguna vista asignada</span>';
        }
        html += '</div></div>';

        html += '<div class="insp-section">';
        html += '<div class="insp-section-title">Rejillas y Niveles controlados (' + (sb.grids.length + sb.levels.length) + ')</div>';
        html += '<div class="dep-chips">';
        if (sb.grids.length || sb.levels.length) {
            sb.grids.forEach(gr => {
                html += '<span class="dep-chip dep-chip-accent">Rejilla: ' + escapeHtml(gr.name) + '</span>';
            });
            sb.levels.forEach(lv => {
                html += '<span class="dep-chip dep-chip-accent">Nivel: ' + escapeHtml(lv.name) + '</span>';
            });
        } else {
            html += '<span class="dep-chip">Ninguna rejilla ni nivel vinculado</span>';
        }
        html += '</div></div>';

        body.innerHTML = html;
    }

    function renderPreview3D() {
        if (!appState.preview3d) return;
        const boxesWithPending = appState.scopeBoxes.map(sb => {
            const pendingName = appState.pendingRenames[sb.id];
            return pendingName !== undefined ? Object.assign({}, sb, { pendingName: pendingName }) : sb;
        });

        appState.preview3d.setData({
            scopeBoxes: boxesWithPending,
            levels: appState.levels,
            grids: appState.grids,
            selectedIds: appState.checkedIds,
            focusedId: appState.focusedId,
            deletedIds: appState.pendingDeletes,
            options: appState.previewOptions
        });
    }

    function renderFooterState() {
        const pendingCount = countPendingChanges();
        const badge = document.getElementById("lblPendingChanges");
        const btnDiscard = document.getElementById("btnDiscardChanges");
        const btnApply = document.getElementById("btnApplyChanges");

        if (pendingCount > 0) {
            badge.textContent = pendingCount + " cambio(s) en espera";
            badge.classList.add("has-changes");
            btnDiscard.disabled = false;
            btnApply.disabled = false;
        } else {
            badge.textContent = "Sin cambios pendientes";
            badge.classList.remove("has-changes");
            btnDiscard.disabled = true;
            btnApply.disabled = true;
        }

        const has3dTarget = appState.checkedIds.size > 0 || appState.focusedId !== null;
        document.getElementById("btnCreate3dView").disabled = !has3dTarget;
    }

    // =========================================================================
    // 6. EXCEL-LIKE KEYBOARD NAVIGATION, DELETE, COPY & PASTE
    // =========================================================================
    function initExcelTableBehavior() {
        window.addEventListener("mouseup", function () {
            appState.isDraggingCells = false;
        });

        const tableWrap = document.getElementById("tableContainer");

        tableWrap.addEventListener("keydown", function (e) {
            if (appState.editingRowId !== null) return;
            if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;

            const rows = appState.renderedRows;
            if (!rows.length) return;

            // Delete / Backspace -> borrar nombres seleccionados estilo Excel
            if (e.key === "Delete" || e.key === "Backspace") {
                const nameTargetIds = [];
                appState.selectedCells.forEach(k => {
                    const parts = k.split(":");
                    if (parts[1] === "name") nameTargetIds.push(parseInt(parts[0], 10));
                });
                if (!nameTargetIds.length && appState.activeCell && appState.activeCell.col === "name") {
                    nameTargetIds.push(appState.activeCell.id);
                }
                if (nameTargetIds.length) {
                    e.preventDefault();
                    nameTargetIds.forEach(id => {
                        if (!appState.pendingDeletes.has(id)) {
                            appState.pendingRenames[id] = "";
                        }
                    });
                    renderAll();
                }
                return;
            }

            // F2 / Enter -> editar celda activa
            if (e.key === "F2" || e.key === "Enter") {
                if (appState.activeCell && appState.activeCell.col === "name") {
                    const idx = rows.findIndex(r => r.id === appState.activeCell.id);
                    if (idx !== -1) {
                        e.preventDefault();
                        startInlineNameEdit(rows[idx], idx, null);
                    }
                }
                return;
            }

            // Ctrl+A -> seleccionar todos los nombres visibles en el listado
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
                e.preventDefault();
                const col = (appState.activeCell && appState.activeCell.col) || "name";
                appState.selectedCells.clear();
                rows.forEach(r => appState.selectedCells.add(cellKey(r.id, col)));
                appState.anchorCell = { id: rows[0].id, col: col };
                appState.activeCell = { id: rows[rows.length - 1].id, col: col };
                updateSelectionVisuals();
                return;
            }

            // Flechas arriba / abajo
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const curId = appState.activeCell ? appState.activeCell.id : (appState.focusedId || rows[0].id);
                const curCol = appState.activeCell ? appState.activeCell.col : "name";
                let idx = rows.findIndex(r => r.id === curId);
                if (idx === -1) idx = 0;
                const nextIdx = e.key === "ArrowDown" ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1);
                const nextSb = rows[nextIdx];

                appState.activeCell = { id: nextSb.id, col: curCol };
                if (e.shiftKey && appState.anchorCell) {
                    selectCellRange(appState.anchorCell, appState.activeCell);
                } else {
                    appState.anchorCell = { id: nextSb.id, col: curCol };
                    appState.selectedCells.clear();
                    appState.selectedCells.add(cellKey(nextSb.id, curCol));
                }
                appState.focusedId = nextSb.id;
                updateSelectionVisuals();
                renderInspector();
                renderPreview3D();
                updateTopActionButtons();
                return;
            }

            // Ctrl+C -> copiar celdas seleccionadas
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
                const lines = [];
                rows.forEach(r => {
                    const hasName = appState.selectedCells.has(cellKey(r.id, "name"));
                    const hasWs = appState.selectedCells.has(cellKey(r.id, "workset"));
                    if (hasName && hasWs) {
                        lines.push(getEffectiveName(r) + "\t" + getWorksetNameById(getEffectiveWorksetId(r), r.workset_name));
                    } else if (hasName) {
                        lines.push(getEffectiveName(r));
                    } else if (hasWs) {
                        lines.push(getWorksetNameById(getEffectiveWorksetId(r), r.workset_name));
                    }
                });
                if (lines.length && navigator.clipboard) {
                    e.preventDefault();
                    navigator.clipboard.writeText(lines.join("\n"));
                    showToast(lines.length + " celda(s) copiada(s) al portapapeles.", "info");
                }
                return;
            }

            // Ctrl+V -> pegar desde Excel
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
                if (!navigator.clipboard || !navigator.clipboard.readText) return;
                e.preventDefault();
                navigator.clipboard.readText().then(text => {
                    if (!text) return;
                    const lines = text.replace(/\r/g, "").split("\n");
                    if (lines.length && lines[lines.length - 1] === "") lines.pop();
                    if (!lines.length) return;

                    const active = appState.activeCell || (rows.length ? { id: rows[0].id, col: "name" } : null);
                    if (!active) return;

                    const selectedIdsOrdered = rows
                        .filter(r => appState.selectedCells.has(cellKey(r.id, active.col)))
                        .map(r => r.id);

                    if (active.col === "name") {
                        if (lines.length === 1 && selectedIdsOrdered.length > 1) {
                            selectedIdsOrdered.forEach(id => applyPastedName(id, lines[0]));
                        } else {
                            let startIdx = rows.findIndex(r => r.id === active.id);
                            if (startIdx === -1) startIdx = 0;
                            lines.forEach((line, i) => {
                                if (startIdx + i < rows.length) {
                                    applyPastedName(rows[startIdx + i].id, line.split("\t")[0]);
                                }
                            });
                        }
                        renderAll();
                        showToast("Nombres pegados desde portapapeles.", "info");
                    } else if (active.col === "workset" && appState.isWorkshared) {
                        let startIdx = rows.findIndex(r => r.id === active.id);
                        if (startIdx === -1) startIdx = 0;
                        const targets = (lines.length === 1 && selectedIdsOrdered.length > 1)
                            ? selectedIdsOrdered
                            : lines.map((_, i) => (startIdx + i < rows.length ? rows[startIdx + i].id : null)).filter(Boolean);

                        targets.forEach((tid, idx) => {
                            const wsText = (lines[Math.min(idx, lines.length - 1)] || "").trim().toLowerCase();
                            const matchWs = appState.worksets.find(w => w.name.toLowerCase() === wsText);
                            const sb = appState.scopeBoxes.find(x => x.id === tid);
                            if (matchWs && sb) {
                                if (matchWs.id === sb.workset_id) delete appState.pendingWorksets[tid];
                                else appState.pendingWorksets[tid] = matchWs.id;
                            }
                        });
                        renderAll();
                        showToast("Worksets pegados desde portapapeles.", "info");
                    }
                }).catch(() => {});
                return;
            }

            // Escritura directa de caracteres sobre celda Nombre activa (como Excel)
            if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
                if (appState.activeCell && appState.activeCell.col === "name") {
                    const idx = rows.findIndex(r => r.id === appState.activeCell.id);
                    if (idx !== -1) {
                        e.preventDefault();
                        startInlineNameEdit(rows[idx], idx, e.key);
                    }
                }
            }
        });
    }

    function applyPastedName(sbId, rawVal) {
        const val = (rawVal || "").trim();
        const sb = appState.scopeBoxes.find(x => x.id === sbId);
        if (!sb || appState.pendingDeletes.has(sbId)) return;
        if (val === "") appState.pendingRenames[sbId] = "";
        else if (val !== sb.name) appState.pendingRenames[sbId] = val;
        else delete appState.pendingRenames[sbId];
    }

    // =========================================================================
    // 7. EVENTOS DE USUARIO Y ACCIONES EN LOTE
    // =========================================================================
    function bindUIEvents() {
        document.getElementById("btnRefresh").addEventListener("click", () => postToRevit("refresh_data", {}));
        document.getElementById("btnClose").addEventListener("click", () => postToRevit("close_window", {}));

        document.getElementById("btnToggleBatchBar").addEventListener("click", function () {
            const panel = document.getElementById("topToolsPanel");
            const res = document.getElementById("topToolsResizer");
            const collapsed = panel.classList.toggle("collapsed");
            res.classList.toggle("hidden-resizer", collapsed);
            this.textContent = collapsed ? "Mostrar Barra" : "Ocultar Barra";
            if (appState.preview3d) appState.preview3d.resize();
        });

        // Filters
        document.getElementById("txtSearch").addEventListener("input", function () {
            appState.searchText = this.value;
            renderTable();
        });
        document.getElementById("selFilterWorkset").addEventListener("change", function () {
            appState.filterWorkset = this.value;
            renderTable();
        });
        document.getElementById("chkOnlyOrphans").addEventListener("change", function () {
            appState.onlyOrphans = this.checked;
            renderTable();
        });
        document.getElementById("chkOnlyModified").addEventListener("change", function () {
            appState.onlyModified = this.checked;
            renderTable();
        });
        document.getElementById("btnClearFilters").addEventListener("click", function () {
            appState.searchText = "";
            appState.filterWorkset = "__ALL__";
            appState.onlyOrphans = false;
            appState.onlyModified = false;
            document.getElementById("txtSearch").value = "";
            document.getElementById("selFilterWorkset").value = "__ALL__";
            document.getElementById("chkOnlyOrphans").checked = false;
            document.getElementById("chkOnlyModified").checked = false;
            renderTable();
        });

        // Selection helpers
        document.getElementById("chkHeaderAll").addEventListener("change", function () {
            const visible = getFilteredSortedBoxes();
            if (this.checked) visible.forEach(r => appState.checkedIds.add(r.id));
            else visible.forEach(r => appState.checkedIds.delete(r.id));
            renderAll();
        });
        document.getElementById("btnSelectAllVisible").addEventListener("click", function () {
            getFilteredSortedBoxes().forEach(r => appState.checkedIds.add(r.id));
            renderAll();
        });
        document.getElementById("btnSelectNone").addEventListener("click", function () {
            appState.checkedIds.clear();
            renderAll();
        });

        // Sorting
        document.querySelectorAll("#scopeTable thead th.sortable").forEach(th => {
            th.addEventListener("click", function () {
                const field = th.dataset.sort;
                if (appState.sortField === field) appState.sortAsc = !appState.sortAsc;
                else { appState.sortField = field; appState.sortAsc = true; }
                renderTable();
            });
        });

        // Eliminar / Restaurar / Purgar Huérfanas
        document.getElementById("btnMarkDeleteSelected").addEventListener("click", function () {
            const targets = appState.checkedIds.size > 0
                ? Array.from(appState.checkedIds)
                : (appState.focusedId !== null ? [appState.focusedId] : []);
            if (!targets.length) {
                showToast("Marca o selecciona al menos una Scope Box para eliminar.", "warn");
                return;
            }
            let affectedDeps = 0;
            targets.forEach(id => {
                const sb = appState.scopeBoxes.find(x => x.id === id);
                if (sb) affectedDeps += sb.usage_count;
                appState.pendingDeletes.add(id);
            });
            renderAll();
            if (affectedDeps > 0) {
                showToast("Aviso: hay " + affectedDeps + " vista(s)/rejilla(s)/nivel(es) vinculados a las cajas marcadas.", "warn");
            }
        });

        document.getElementById("btnUnmarkDeleteSelected").addEventListener("click", function () {
            const targets = appState.checkedIds.size > 0
                ? Array.from(appState.checkedIds)
                : (appState.focusedId !== null ? [appState.focusedId] : []);
            targets.forEach(id => appState.pendingDeletes.delete(id));
            renderAll();
        });

        document.getElementById("btnPurgeOrphans").addEventListener("click", function () {
            const orphans = appState.scopeBoxes.filter(sb => sb.is_orphan);
            if (!orphans.length) {
                showToast("No hay Scope Boxes huérfanas en el modelo.", "info");
                return;
            }
            orphans.forEach(sb => {
                appState.checkedIds.add(sb.id);
                appState.pendingDeletes.add(sb.id);
            });
            renderAll();
            showToast(orphans.length + " Scope Box(es) huérfanas marcadas para eliminar. Pulsa 'Aplicar cambios' para confirmar.", "warn");
        });

        // Export CSV
        document.getElementById("btnExportCsv").addEventListener("click", function () {
            const rows = getFilteredSortedBoxes().map(sb => {
                const g = sb.geometry || {};
                return {
                    id: sb.id,
                    name: getEffectiveName(sb),
                    workset_name: getWorksetNameById(getEffectiveWorksetId(sb), sb.workset_name),
                    width: g.width || 0,
                    depth: g.depth || 0,
                    height: g.height || 0,
                    z_min: g.z_min || 0,
                    z_max: g.z_max || 0,
                    angle_deg: g.angle_deg || 0,
                    views_count: sb.views.length,
                    grids_count: sb.grids.length,
                    levels_count: sb.levels.length,
                    is_orphan: sb.is_orphan
                };
            });
            postToRevit("export_csv", { rows: rows });
        });

        // Preview 3D controls
        document.querySelectorAll(".btn-cam").forEach(btn => {
            btn.addEventListener("click", function () {
                document.querySelectorAll(".btn-cam").forEach(b => b.classList.remove("active"));
                this.classList.add("active");
                if (appState.preview3d) appState.preview3d.setCameraPreset(this.dataset.cam);
            });
        });
        document.getElementById("btnCamFit").addEventListener("click", () => {
            if (appState.preview3d) appState.preview3d.fitView();
        });
        document.getElementById("chkShowLevels").addEventListener("change", function () {
            appState.previewOptions.showLevels = this.checked;
            if (appState.preview3d) appState.preview3d.setOptions(appState.previewOptions);
        });
        document.getElementById("chkShowGrids").addEventListener("change", function () {
            appState.previewOptions.showGrids = this.checked;
            if (appState.preview3d) appState.preview3d.setOptions(appState.previewOptions);
        });
        document.getElementById("chkShowLabels").addEventListener("change", function () {
            appState.previewOptions.showLabels = this.checked;
            if (appState.preview3d) appState.preview3d.setOptions(appState.previewOptions);
        });
        document.getElementById("chkPreviewSelectedOnly").addEventListener("change", function () {
            appState.previewOptions.selectedOnly = this.checked;
            if (appState.preview3d) appState.preview3d.setOptions(appState.previewOptions);
        });

        // Actions
        document.getElementById("btnAlignSectionBox").addEventListener("click", function () {
            if (appState.focusedId !== null) {
                postToRevit("align_section_box", { scope_box_id: appState.focusedId });
            }
        });
        document.getElementById("btnAssignViews").addEventListener("click", openAssignViewsModal);

        // Modal Assign Views
        document.getElementById("btnCloseAssignModal").addEventListener("click", closeAssignViewsModal);
        document.getElementById("btnCancelAssignModal").addEventListener("click", closeAssignViewsModal);
        document.getElementById("txtSearchViews").addEventListener("input", renderModalViewsList);
        document.getElementById("btnModalSelectFilteredViews").addEventListener("click", function () {
            const q = document.getElementById("txtSearchViews").value.trim().toLowerCase();
            appState.assignableViews.forEach(v => {
                if (!v.can_assign) return;
                if (!q || v.name.toLowerCase().includes(q) || v.view_type.toLowerCase().includes(q)) {
                    appState.modalSelectedViewIds.add(v.id);
                }
            });
            renderModalViewsList();
        });
        document.getElementById("btnModalClearViews").addEventListener("click", function () {
            appState.modalSelectedViewIds.clear();
            renderModalViewsList();
        });
        document.getElementById("btnConfirmAssignModal").addEventListener("click", function () {
            const sbId = appState.modalTargetSbId;
            if (sbId !== null) {
                appState.pendingViewAssigns[sbId] = new Set(appState.modalSelectedViewIds);
                closeAssignViewsModal();
                renderAll();
                showToast("Asignación a vistas preparada en Staging.", "info");
            }
        });

        // Footer Actions
        document.getElementById("btnDiscardChanges").addEventListener("click", () => clearPendingChanges(true));
        document.getElementById("btnApplyChanges").addEventListener("click", submitChangesToRevit);
        document.getElementById("btnCreate3dView").addEventListener("click", function () {
            const ids = appState.checkedIds.size > 0
                ? Array.from(appState.checkedIds)
                : (appState.focusedId !== null ? [appState.focusedId] : []);
            if (!ids.length) {
                showToast("Selecciona al menos una Scope Box para generar la vista 3D.", "warn");
                return;
            }
            const viewName = document.getElementById("txt3dViewName").value.trim() || "3D_ScopeBoxes_Isolated";
            const closeAfter = document.getElementById("chkCloseAfter3d").checked;
            postToRevit("create_3d_view", {
                scope_box_ids: ids,
                view_name: viewName,
                close_after: closeAfter
            });
        });
    }

    function submitChangesToRevit() {
        const emptyIds = Object.keys(appState.pendingRenames).filter(id => {
            const intId = parseInt(id, 10);
            return !appState.pendingDeletes.has(intId) && appState.pendingRenames[id].trim() === "";
        });
        if (emptyIds.length > 0) {
            showToast("Hay " + emptyIds.length + " Scope Box(es) con nombre vacío. Escribe o restaura un nombre antes de aplicar.", "error");
            return;
        }

        const renames = Object.keys(appState.pendingRenames).map(id => ({
            id: parseInt(id, 10),
            name: appState.pendingRenames[id]
        }));
        const worksets = Object.keys(appState.pendingWorksets).map(id => ({
            id: parseInt(id, 10),
            workset_id: appState.pendingWorksets[id]
        }));
        const deletes = Array.from(appState.pendingDeletes);
        const view_assignments = [];
        Object.keys(appState.pendingViewAssigns).forEach(sbId => {
            const s = appState.pendingViewAssigns[sbId];
            if (s && s.size > 0) {
                view_assignments.push({
                    scope_box_id: parseInt(sbId, 10),
                    view_ids: Array.from(s)
                });
            }
        });

        if (deletes.length > 0) {
            let totalAffected = 0;
            deletes.forEach(id => {
                const sb = appState.scopeBoxes.find(x => x.id === id);
                if (sb) totalAffected += sb.usage_count;
            });
            const msg = totalAffected > 0
                ? "¿Confirmas eliminar " + deletes.length + " Scope Box(es)? Hay " + totalAffected + " vista(s)/rejilla(s)/nivel(es) vinculados que perderán su recorte."
                : "¿Confirmas eliminar " + deletes.length + " Scope Box(es) huérfana(s)?";
            if (!window.confirm(msg)) return;
        }

        postToRevit("apply_changes", {
            renames: renames,
            worksets: worksets,
            deletes: deletes,
            view_assignments: view_assignments
        });
    }

    function openAssignViewsModal() {
        const targetId = appState.focusedId !== null
            ? appState.focusedId
            : (appState.checkedIds.size > 0 ? Array.from(appState.checkedIds)[0] : null);
        const sb = appState.scopeBoxes.find(x => x.id === targetId);
        if (!sb) return;

        appState.modalTargetSbId = sb.id;
        appState.modalSelectedViewIds = new Set(appState.pendingViewAssigns[sb.id] || []);
        document.getElementById("lblModalAssignTitle").textContent = "Asignar '" + (getEffectiveName(sb) || sb.name) + "' a Vistas";
        document.getElementById("txtSearchViews").value = "";
        document.getElementById("modalAssignViews").classList.remove("hidden");
        renderModalViewsList();
    }

    function closeAssignViewsModal() {
        document.getElementById("modalAssignViews").classList.add("hidden");
    }

    function renderModalViewsList() {
        const listEl = document.getElementById("modalViewsList");
        const q = document.getElementById("txtSearchViews").value.trim().toLowerCase();
        listEl.innerHTML = "";

        const filtered = appState.assignableViews.filter(v => {
            if (!v.can_assign) return false;
            return !q || v.name.toLowerCase().includes(q) || v.view_type.toLowerCase().includes(q);
        });

        filtered.forEach(v => {
            const row = document.createElement("label");
            row.className = "modal-view-item";
            const left = document.createElement("span");
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.style.marginRight = "8px";
            chk.style.accentColor = "rgb(0, 0, 255)";
            chk.checked = appState.modalSelectedViewIds.has(v.id);
            chk.addEventListener("change", function () {
                if (chk.checked) appState.modalSelectedViewIds.add(v.id);
                else appState.modalSelectedViewIds.delete(v.id);
                document.getElementById("lblModalViewsCount").textContent = appState.modalSelectedViewIds.size + " vistas seleccionadas";
            });
            left.appendChild(chk);
            left.appendChild(document.createTextNode(v.name));

            const right = document.createElement("span");
            right.className = "modal-view-type";
            right.textContent = v.view_type;

            row.appendChild(left);
            row.appendChild(right);
            listEl.appendChild(row);
        });

        document.getElementById("lblModalViewsCount").textContent = appState.modalSelectedViewIds.size + " vistas seleccionadas";
    }

    // =========================================================================
    // 8. TOASTS & UTILITIES
    // =========================================================================
    function showToast(msg, type) {
        const cont = document.getElementById("toastContainer");
        const el = document.createElement("div");
        el.className = "toast " + (type || "info");
        el.textContent = msg;
        cont.appendChild(el);
        setTimeout(() => {
            if (el.parentNode) el.parentNode.removeChild(el);
        }, 3800);
    }

    function escapeHtml(str) {
        return String(str || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function loadMockDataForStandaloneTest() {
        loadModelData({
            doc_title: "Demo_Edificio_Central.rvt",
            is_workshared: true,
            worksets: [{ id: 1, name: "00_Shared Levels & Grids" }, { id: 2, name: "01_Architecture" }],
            levels: [
                { id: 10, name: "N00 Baja", elevation: 0.0, scope_box_id: 101 },
                { id: 11, name: "N01 Primera", elevation: 4.0, scope_box_id: -1 }
            ],
            grids: [
                { id: 20, name: "A", p0: [-10, -8, 0], p1: [14, -8, 0], scope_box_id: 101 }
            ],
            assignable_views: [
                { id: 300, name: "Planta Baja - Sector A", view_type: "FloorPlan", scope_box_id: 101, can_assign: true }
            ],
            scope_boxes: [
                {
                    id: 101, name: "Sector_A_Norte", workset_id: 1, workset_name: "00_Shared Levels & Grids",
                    usage_count: 2, is_orphan: false,
                    views: [{ id: 300, name: "Planta Baja - Sector A", view_type: "FloorPlan" }],
                    grids: [{ id: 20, name: "A" }],
                    levels: [{ id: 10, name: "N00 Baja", elevation: 0.0 }],
                    intersected_levels: [{ id: 10, name: "N00 Baja", elevation: 0.0 }, { id: 11, name: "N01 Primera", elevation: 4.0 }],
                    geometry: {
                        width: 14, depth: 10, height: 6, z_min: -0.5, z_max: 5.5, angle_deg: 15, center: [1, 0, 2.5],
                        bbox_min: [-8.6, -5, -0.5], bbox_max: [8, 8.4, 5.5],
                        edges: [
                            [-6, -5, -0.5, 8, -1.2, -0.5], [8, -1.2, -0.5, 5.4, 8.4, -0.5], [5.4, 8.4, -0.5, -8.6, 4.6, -0.5], [-8.6, 4.6, -0.5, -6, -5, -0.5],
                            [-6, -5, 5.5, 8, -1.2, 5.5], [8, -1.2, 5.5, 5.4, 8.4, 5.5], [5.4, 8.4, 5.5, -8.6, 4.6, 5.5], [-8.6, 4.6, 5.5, -6, -5, 5.5],
                            [-6, -5, -0.5, -6, -5, 5.5], [8, -1.2, -0.5, 8, -1.2, 5.5], [5.4, 8.4, -0.5, 5.4, 8.4, 5.5], [-8.6, 4.6, -0.5, -8.6, 4.6, 5.5]
                        ]
                    }
                }
            ]
        });
    }

    // =========================================================================
    // 9. INIT
    // =========================================================================
    document.addEventListener("DOMContentLoaded", function () {
        const canvas = document.getElementById("previewCanvas");
        appState.preview3d = new window.ScopeBoxPreview3D(canvas, function (clickedId) {
            appState.focusedId = clickedId;
            renderTable();
            renderInspector();
            renderPreview3D();
            updateTopActionButtons();
        });

        initResizers();
        initExcelTableBehavior();
        bindUIEvents();
        initBridgeListener();
    });
})();
