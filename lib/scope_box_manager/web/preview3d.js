/* -*- coding: utf-8 -*-
 * Interactive 3D/2D HTML5 Canvas Preview Engine for Scope Box Manager.
 * Zero external dependencies. Supports rotated Scope Boxes, Levels, Grids,
 * orbit/pan/zoom, preset views, and click hit-testing.
 */

(function (global) {
    "use strict";

    function ScopeBoxPreview3D(canvas, onBoxClicked) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.onBoxClicked = onBoxClicked;

        this.scopeBoxes = [];
        this.levels = [];
        this.grids = [];
        this.selectedIds = new Set();
        this.focusedId = null;
        this.deletedIds = new Set();
        this.modifiedIds = new Set();

        this.options = {
            showLevels: true,
            showGrids: true,
            showLabels: true,
            selectedOnly: false
        };

        this.yaw = -38 * Math.PI / 180;
        this.pitch = 28 * Math.PI / 180;
        this.zoom = 1.0;
        this.panX = 0;
        this.panY = 0;
        this.target = [0, 0, 0];
        this.baseScale = 10;

        this.bounds = {
            minX: -10, maxX: 10,
            minY: -10, maxY: 10,
            minZ: 0, maxZ: 10
        };

        this._dragging = false;
        this._dragMode = "orbit";
        this._downPos = { x: 0, y: 0 };
        this._lastPos = { x: 0, y: 0 };
        this._movedDist = 0;
        this._projectedBoxes = [];

        this._bindEvents();
        this.resize();
    }

    ScopeBoxPreview3D.prototype._bindEvents = function () {
        var self = this;
        var c = this.canvas;

        c.addEventListener("contextmenu", function (e) {
            e.preventDefault();
        });

        c.addEventListener("mousedown", function (e) {
            self._dragging = true;
            self._downPos = { x: e.clientX, y: e.clientY };
            self._lastPos = { x: e.clientX, y: e.clientY };
            self._movedDist = 0;
            self._dragMode = (e.button === 2 || e.button === 1 || e.shiftKey) ? "pan" : "orbit";
        });

        window.addEventListener("mousemove", function (e) {
            if (!self._dragging) return;
            var dx = e.clientX - self._lastPos.x;
            var dy = e.clientY - self._lastPos.y;
            self._lastPos = { x: e.clientX, y: e.clientY };
            self._movedDist += Math.hypot(dx, dy);

            if (self._dragMode === "pan") {
                self.panX += dx;
                self.panY += dy;
            } else {
                self.yaw += dx * 0.008;
                self.pitch += dy * 0.008;
                var maxPitch = Math.PI / 2;
                if (self.pitch > maxPitch) self.pitch = maxPitch;
                if (self.pitch < -maxPitch) self.pitch = -maxPitch;
            }
            self.render();
        });

        window.addEventListener("mouseup", function (e) {
            if (!self._dragging) return;
            self._dragging = false;
            if (self._movedDist < 5 && e.button === 0) {
                var rect = self.canvas.getBoundingClientRect();
                var mx = e.clientX - rect.left;
                var my = e.clientY - rect.top;
                self._handleClick(mx, my);
            }
        });

        c.addEventListener("wheel", function (e) {
            e.preventDefault();
            var factor = e.deltaY < 0 ? 1.12 : 0.89;
            self.zoom = Math.max(0.15, Math.min(25.0, self.zoom * factor));
            self.render();
        }, { passive: false });

        if (typeof ResizeObserver !== "undefined" && c.parentElement) {
            this._ro = new ResizeObserver(function () {
                self.resize();
            });
            this._ro.observe(c.parentElement);
        }
    };

    ScopeBoxPreview3D.prototype.resize = function () {
        var wrap = this.canvas.parentElement;
        if (!wrap) return;
        var w = wrap.clientWidth;
        var h = wrap.clientHeight;
        if (w <= 0 || h <= 0) return;

        var dpr = window.devicePixelRatio || 1;
        this.canvas.width = Math.floor(w * dpr);
        this.canvas.height = Math.floor(h * dpr);
        this.cssWidth = w;
        this.cssHeight = h;
        this.dpr = dpr;
        this._computeBaseScale();
        this.render();
    };

    ScopeBoxPreview3D.prototype.setData = function (data) {
        this.scopeBoxes = data.scopeBoxes || [];
        this.levels = data.levels || [];
        this.grids = data.grids || [];
        this.selectedIds = data.selectedIds || new Set();
        this.focusedId = data.focusedId != null ? data.focusedId : null;
        this.deletedIds = data.deletedIds || new Set();
        this.modifiedIds = data.modifiedIds || new Set();
        if (data.options) {
            this.options = Object.assign({}, this.options, data.options);
        }
        this._computeBounds();
        this._computeBaseScale();
        this.render();
    };

    ScopeBoxPreview3D.prototype.setOptions = function (opts) {
        this.options = Object.assign({}, this.options, opts);
        this._computeBounds();
        this._computeBaseScale();
        this.render();
    };

    ScopeBoxPreview3D.prototype.setCameraPreset = function (preset) {
        if (preset === "iso") {
            this.yaw = -38 * Math.PI / 180;
            this.pitch = 28 * Math.PI / 180;
        } else if (preset === "top") {
            this.yaw = 0;
            this.pitch = Math.PI / 2;
        } else if (preset === "front") {
            this.yaw = 0;
            this.pitch = 0;
        } else if (preset === "right") {
            this.yaw = -Math.PI / 2;
            this.pitch = 0;
        }
        this.fitView();
    };

    ScopeBoxPreview3D.prototype.fitView = function () {
        this.panX = 0;
        this.panY = 0;
        this.zoom = 1.0;
        this._computeBounds();
        this._computeBaseScale();
        this.render();
    };

    ScopeBoxPreview3D.prototype._computeBounds = function () {
        var minX = Infinity, maxX = -Infinity;
        var minY = Infinity, maxY = -Infinity;
        var minZ = Infinity, maxZ = -Infinity;

        function pushPt(x, y, z) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }

        var visibleBoxes = this._getVisibleBoxes();
        var boxesToBound = visibleBoxes.length > 0 ? visibleBoxes : this.scopeBoxes;

        boxesToBound.forEach(function (sb) {
            var edges = (sb.geometry && sb.geometry.edges) || [];
            edges.forEach(function (e) {
                pushPt(e[0], e[1], e[2]);
                pushPt(e[3], e[4], e[5]);
            });
        });

        if (!this.options.selectedOnly && this.options.showGrids) {
            this.grids.forEach(function (g) {
                if (g.p0 && g.p1) {
                    pushPt(g.p0[0], g.p0[1], g.p0[2]);
                    pushPt(g.p1[0], g.p1[1], g.p1[2]);
                }
            });
        }

        if (!isFinite(minZ) && this.levels.length > 0) {
            this.levels.forEach(function (l) {
                if (l.elevation < minZ) minZ = l.elevation;
                if (l.elevation > maxZ) maxZ = l.elevation;
            });
        }

        if (!isFinite(minX)) {
            minX = -10; maxX = 10;
            minY = -10; maxY = 10;
        }
        if (!isFinite(minZ)) {
            minZ = 0; maxZ = 10;
        }

        var padX = Math.max(2, (maxX - minX) * 0.08);
        var padY = Math.max(2, (maxY - minY) * 0.08);
        this.bounds = {
            minX: minX - padX, maxX: maxX + padX,
            minY: minY - padY, maxY: maxY + padY,
            minZ: minZ, maxZ: maxZ
        };
        this.target = [
            (minX + maxX) / 2,
            (minY + maxY) / 2,
            (minZ + maxZ) / 2
        ];
    };

    ScopeBoxPreview3D.prototype._computeBaseScale = function () {
        var w = this.cssWidth || 500;
        var h = this.cssHeight || 400;
        var spanX = this.bounds.maxX - this.bounds.minX;
        var spanY = this.bounds.maxY - this.bounds.minY;
        var spanZ = this.bounds.maxZ - this.bounds.minZ;
        var diag = Math.sqrt(spanX * spanX + spanY * spanY + spanZ * spanZ);
        if (diag < 1) diag = 10;
        this.baseScale = (Math.min(w, h) * 0.76) / diag;
    };

    ScopeBoxPreview3D.prototype._project = function (x, y, z) {
        var dx = x - this.target[0];
        var dy = y - this.target[1];
        var dz = z - this.target[2];

        var cy = Math.cos(this.yaw);
        var sy = Math.sin(this.yaw);
        var x1 = dx * cy - dy * sy;
        var y1 = dx * sy + dy * cy;

        var cp = Math.cos(this.pitch);
        var sp = Math.sin(this.pitch);
        var screenX = x1;
        var screenY = -dz * cp - y1 * sp;
        var depth = y1 * cp - dz * sp;

        var s = this.baseScale * this.zoom;
        var cx = (this.cssWidth || 500) / 2 + this.panX;
        var cyScreen = (this.cssHeight || 400) / 2 + this.panY;

        return {
            x: cx + screenX * s,
            y: cyScreen + screenY * s,
            depth: depth
        };
    };

    ScopeBoxPreview3D.prototype._getVisibleBoxes = function () {
        var self = this;
        if (!this.options.selectedOnly) {
            return this.scopeBoxes;
        }
        return this.scopeBoxes.filter(function (sb) {
            return self.selectedIds.has(sb.id) || sb.id === self.focusedId;
        });
    };

    ScopeBoxPreview3D.prototype._handleClick = function (mx, my) {
        var bestId = null;
        var bestDist = 18;

        for (var i = 0; i < this._projectedBoxes.length; i++) {
            var item = this._projectedBoxes[i];
            var dCenter = Math.hypot(mx - item.center.x, my - item.center.y);
            if (dCenter < bestDist) {
                bestDist = dCenter;
                bestId = item.id;
            }
            for (var j = 0; j < item.edges.length; j++) {
                var seg = item.edges[j];
                var d = pointToSegmentDist(mx, my, seg[0].x, seg[0].y, seg[1].x, seg[1].y);
                if (d < bestDist) {
                    bestDist = d;
                    bestId = item.id;
                }
            }
        }

        if (bestId !== null && typeof this.onBoxClicked === "function") {
            this.onBoxClicked(bestId);
        }
    };

    ScopeBoxPreview3D.prototype.render = function () {
        var ctx = this.ctx;
        var w = this.cssWidth || 500;
        var h = this.cssHeight || 400;
        var dpr = this.dpr || 1;

        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        ctx.fillStyle = "#fbfdff";
        ctx.fillRect(0, 0, w, h);

        var focusedBox = null;
        for (var k = 0; k < this.scopeBoxes.length; k++) {
            if (this.scopeBoxes[k].id === this.focusedId) {
                focusedBox = this.scopeBoxes[k];
                break;
            }
        }

        if (this.options.showGrids && !this.options.selectedOnly && this.grids.length > 0) {
            this._renderGrids(ctx, focusedBox);
        }

        if (this.options.showLevels && !this.options.selectedOnly && this.levels.length > 0) {
            this._renderLevels(ctx, focusedBox);
        }

        this._renderScopeBoxes(ctx);
        this._renderAxisTriad(ctx, w, h);

        ctx.restore();
    };

    ScopeBoxPreview3D.prototype._renderGrids = function (ctx, focusedBox) {
        var baseZ = this.bounds.minZ;
        var self = this;

        this.grids.forEach(function (g) {
            if (!g.p0 || !g.p1) return;
            var isControlled = focusedBox && g.scope_box_id === focusedBox.id;
            var p0 = self._project(g.p0[0], g.p0[1], baseZ);
            var p1 = self._project(g.p1[0], g.p1[1], baseZ);

            ctx.save();
            ctx.beginPath();
            if (isControlled) {
                ctx.strokeStyle = "rgba(0, 0, 255, 0.85)";
                ctx.lineWidth = 1.6;
                ctx.setLineDash([]);
            } else {
                ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
                ctx.lineWidth = 1;
                ctx.setLineDash([4, 4]);
            }
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
            ctx.stroke();

            if (self.options.showLabels) {
                ctx.setLineDash([]);
                ctx.fillStyle = isControlled ? "rgb(0, 0, 255)" : "#64748b";
                ctx.font = (isControlled ? "600 " : "") + "10px Segoe UI";
                ctx.fillText(g.name, p1.x + 4, p1.y + 3);
            }
            ctx.restore();
        });
    };

    ScopeBoxPreview3D.prototype._renderLevels = function (ctx, focusedBox) {
        var b = this.bounds;
        var self = this;

        this.levels.forEach(function (lvl) {
            var z = lvl.elevation;
            var isControlled = focusedBox && lvl.scope_box_id === focusedBox.id;
            var isIntersected = focusedBox && focusedBox.geometry &&
                z >= (focusedBox.geometry.z_min - 0.05) &&
                z <= (focusedBox.geometry.z_max + 0.05);

            var c0 = self._project(b.minX, b.minY, z);
            var c1 = self._project(b.maxX, b.minY, z);
            var c2 = self._project(b.maxX, b.maxY, z);
            var c3 = self._project(b.minX, b.maxY, z);

            ctx.save();
            ctx.beginPath();
            ctx.moveTo(c0.x, c0.y);
            ctx.lineTo(c1.x, c1.y);
            ctx.lineTo(c2.x, c2.y);
            ctx.lineTo(c3.x, c3.y);
            ctx.closePath();

            if (isControlled) {
                ctx.fillStyle = "rgba(0, 0, 255, 0.06)";
                ctx.fill();
                ctx.strokeStyle = "rgb(0, 0, 255)";
                ctx.lineWidth = 1.4;
            } else if (isIntersected) {
                ctx.fillStyle = "rgba(0, 0, 255, 0.03)";
                ctx.fill();
                ctx.strokeStyle = "rgba(0, 0, 255, 0.35)";
                ctx.lineWidth = 1;
                ctx.setLineDash([5, 3]);
            } else {
                ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
                ctx.lineWidth = 0.8;
                ctx.setLineDash([3, 4]);
            }
            ctx.stroke();

            if (self.options.showLabels) {
                ctx.setLineDash([]);
                ctx.fillStyle = isControlled ? "rgb(0, 0, 255)" : (isIntersected ? "#1e40af" : "#94a3b8");
                ctx.font = "10px Segoe UI";
                ctx.fillText(lvl.name + " (" + z.toFixed(2) + "m)", c0.x + 4, c0.y - 3);
            }
            ctx.restore();
        });
    };

    ScopeBoxPreview3D.prototype._renderScopeBoxes = function (ctx) {
        var self = this;
        var boxes = this._getVisibleBoxes().slice();

        boxes.sort(function (a, b) {
            var scoreA = (a.id === self.focusedId ? 3 : (self.selectedIds.has(a.id) ? 2 : 0));
            var scoreB = (b.id === self.focusedId ? 3 : (self.selectedIds.has(b.id) ? 2 : 0));
            return scoreA - scoreB;
        });

        this._projectedBoxes = [];

        boxes.forEach(function (sb) {
            var geom = sb.geometry || {};
            var edges = geom.edges || [];
            var center3d = geom.center || [0, 0, 0];
            var isFocused = sb.id === self.focusedId;
            var isChecked = self.selectedIds.has(sb.id);
            var isDeleted = self.deletedIds.has(sb.id);

            var projCenter = self._project(center3d[0], center3d[1], center3d[2]);
            var projEdges = [];

            ctx.save();
            ctx.beginPath();
            edges.forEach(function (e) {
                var p0 = self._project(e[0], e[1], e[2]);
                var p1 = self._project(e[3], e[4], e[5]);
                projEdges.push([p0, p1]);
                ctx.moveTo(p0.x, p0.y);
                ctx.lineTo(p1.x, p1.y);
            });

            if (isDeleted) {
                ctx.strokeStyle = "#dc2626";
                ctx.lineWidth = isFocused ? 2.4 : 1.6;
                ctx.setLineDash([5, 4]);
            } else if (isFocused) {
                ctx.strokeStyle = "rgb(0, 0, 255)";
                ctx.lineWidth = 2.6;
                ctx.setLineDash([]);
            } else if (isChecked) {
                ctx.strokeStyle = "rgb(0, 0, 255)";
                ctx.lineWidth = 1.8;
                ctx.setLineDash([]);
            } else {
                ctx.strokeStyle = self.focusedId !== null ? "rgba(71, 85, 105, 0.52)" : "#475569";
                ctx.lineWidth = 1.2;
                ctx.setLineDash([]);
            }
            ctx.stroke();

            if ((isFocused || isChecked) && !isDeleted && edges.length >= 4) {
                ctx.fillStyle = isFocused ? "rgba(0, 0, 255, 0.08)" : "rgba(0, 0, 255, 0.04)";
                var zMin = geom.z_min;
                var botPts = [];
                edges.forEach(function (e) {
                    if (Math.abs(e[2] - zMin) < 0.05 && Math.abs(e[5] - zMin) < 0.05) {
                        botPts.push(self._project(e[0], e[1], e[2]));
                    }
                });
                if (botPts.length >= 3) {
                    var cx = 0, cy = 0;
                    botPts.forEach(function (p) { cx += p.x; cy += p.y; });
                    cx /= botPts.length; cy /= botPts.length;
                    botPts.sort(function (p1, p2) {
                        return Math.atan2(p1.y - cy, p1.x - cx) - Math.atan2(p2.y - cy, p2.x - cx);
                    });
                    ctx.beginPath();
                    ctx.moveTo(botPts[0].x, botPts[0].y);
                    for (var idx = 1; idx < botPts.length; idx++) {
                        ctx.lineTo(botPts[idx].x, botPts[idx].y);
                    }
                    ctx.closePath();
                    ctx.fill();
                }
            }

            if (self.options.showLabels) {
                var labelText = (sb.pendingName !== undefined && sb.pendingName !== "")
                    ? sb.pendingName
                    : (sb.pendingName === "" ? "(vacío)" : sb.name);
                ctx.setLineDash([]);
                ctx.font = (isFocused ? "700 " : (isChecked ? "600 " : "500 ")) + "11px Segoe UI";
                var tw = ctx.measureText(labelText).width;
                var lx = projCenter.x - tw / 2;
                var ly = projCenter.y;

                ctx.fillStyle = isDeleted
                    ? "rgba(254, 226, 226, 0.92)"
                    : (isFocused ? "rgb(0, 0, 255)" : "rgba(255, 255, 255, 0.88)");
                ctx.fillRect(lx - 4, ly - 10, tw + 8, 15);
                if (isChecked && !isFocused && !isDeleted) {
                    ctx.strokeStyle = "rgba(0, 0, 255, 0.45)";
                    ctx.lineWidth = 1;
                    ctx.strokeRect(lx - 4, ly - 10, tw + 8, 15);
                }

                ctx.fillStyle = isDeleted ? "#dc2626" : (isFocused ? "#ffffff" : (isChecked ? "rgb(0, 0, 255)" : "#1e293b"));
                ctx.fillText(labelText, lx, ly + 1);
            }

            ctx.restore();

            self._projectedBoxes.push({
                id: sb.id,
                center: projCenter,
                edges: projEdges
            });
        });
    };

    ScopeBoxPreview3D.prototype._renderAxisTriad = function (ctx, w, h) {
        var ox = 36;
        var oy = h - 38;
        var len = 20;
        var cy = Math.cos(this.yaw);
        var sy = Math.sin(this.yaw);
        var cp = Math.cos(this.pitch);
        var sp = Math.sin(this.pitch);

        function projAxis(vx, vy, vz) {
            var x1 = vx * cy - vy * sy;
            var y1 = vx * sy + vy * cy;
            var sx = x1;
            var syScreen = -vz * cp - y1 * sp;
            return { x: ox + sx * len, y: oy + syScreen * len };
        }

        var axes = [
            { pt: projAxis(1, 0, 0), label: "X", color: "#dc2626" },
            { pt: projAxis(0, 1, 0), label: "Y", color: "#059669" },
            { pt: projAxis(0, 0, 1), label: "Z", color: "rgb(0, 0, 255)" }
        ];

        ctx.save();
        axes.forEach(function (a) {
            ctx.beginPath();
            ctx.strokeStyle = a.color;
            ctx.lineWidth = 1.6;
            ctx.moveTo(ox, oy);
            ctx.lineTo(a.pt.x, a.pt.y);
            ctx.stroke();
            ctx.fillStyle = a.color;
            ctx.font = "600 10px Segoe UI";
            ctx.fillText(a.label, a.pt.x + 3, a.pt.y + 3);
        });
        ctx.restore();
    };

    function pointToSegmentDist(px, py, x1, y1, x2, y2) {
        var dx = x2 - x1;
        var dy = y2 - y1;
        var lenSq = dx * dx + dy * dy;
        if (lenSq === 0) return Math.hypot(px - x1, py - y1);
        var t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
        return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    }

    global.ScopeBoxPreview3D = ScopeBoxPreview3D;
})(window);
