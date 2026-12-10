# -*- coding: utf-8 -*-
"""Consultas y operaciones transaccionales para Scope Boxes en Revit API.

Proporciona funciones desacopladas para:
1. Extraer todas las Scope Boxes (OST_VolumeOfInterest), su Workset, ElementId,
   geometría 3D real rotada (12 aristas y dimensiones en metros) y dependencias
   en Vistas, Rejillas y Niveles.
2. Extraer el contexto espacial del modelo (Niveles, Rejillas y Vistas asignables)
   para la previsualización 3D embebida en WebView2.
3. Aplicar cambios en lote (renombrado, cambio de Workset, eliminación y asignación
   a vistas) dentro de un único TransactionGroup.
4. Generar una Vista 3D limpia aislando únicamente las Scope Boxes seleccionadas.
5. Alinear la Section Box de la vista 3D activa al contorno de una Scope Box.
"""

import math

try:
    from pyrevit import DB, revit, coreutils
    logger = coreutils.logger.get_logger(__file__)
except ImportError:
    DB = None
    revit = None
    logger = None


FEET_TO_METERS = 0.3048


def get_id_val(element_id):
    """Obtiene el valor entero de un ElementId o WorksetId (Revit 2021-2027)."""
    if element_id is None:
        return -1
    if isinstance(element_id, int):
        return element_id
    try:
        return int(getattr(element_id, "Value", getattr(element_id, "IntegerValue", -1)))
    except Exception:
        return -1


def make_element_id(int_val):
    """Crea un DB.ElementId compatible con Revit <=2023 (int) y Revit 2024+ (Int64)."""
    if DB is None:
        return int_val
    try:
        from System import Int64
        return DB.ElementId(Int64(int(int_val)))
    except Exception:
        try:
            return DB.ElementId(int(int_val))
        except Exception:
            return DB.ElementId.InvalidElementId


def _pt_to_meters(xyz):
    return [
        round(float(xyz.X) * FEET_TO_METERS, 4),
        round(float(xyz.Y) * FEET_TO_METERS, 4),
        round(float(xyz.Z) * FEET_TO_METERS, 4),
    ]


def _dist_3d(p1, p2):
    return math.sqrt(
        (p2[0] - p1[0]) ** 2 +
        (p2[1] - p1[1]) ** 2 +
        (p2[2] - p1[2]) ** 2
    )


def _extract_scope_box_geometry(sb):
    """Extrae las 12 aristas reales en metros (respetando rotación) y dimensiones de la Scope Box."""
    edges = []
    vertices_map = {}

    def add_edge(p1_xyz, p2_xyz):
        p1 = _pt_to_meters(p1_xyz)
        p2 = _pt_to_meters(p2_xyz)
        if _dist_3d(p1, p2) < 1e-4:
            return
        edges.append([p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]])
        k1 = (round(p1[0], 3), round(p1[1], 3), round(p1[2], 3))
        k2 = (round(p2[0], 3), round(p2[1], 3), round(p2[2], 3))
        vertices_map[k1] = p1
        vertices_map[k2] = p2

    try:
        opt = DB.Options()
        geom = sb.get_Geometry(opt)
        if geom:
            for obj in geom:
                if isinstance(obj, DB.GeometryInstance):
                    tr = obj.Transform
                    sym = obj.GetSymbolGeometry()
                    if sym:
                        for sub in sym:
                            if isinstance(sub, DB.Line):
                                add_edge(tr.OfPoint(sub.GetEndPoint(0)), tr.OfPoint(sub.GetEndPoint(1)))
                elif isinstance(obj, DB.Line):
                    add_edge(obj.GetEndPoint(0), obj.GetEndPoint(1))
    except Exception as ex:
        if logger:
            logger.debug("No se pudo leer geometria directa de Scope Box {}: {}".format(sb.Name, ex))

    # Respaldo mediante BoundingBoxXYZ si no hubo aristas directas
    if not edges:
        try:
            bbox = sb.get_BoundingBox(None)
            if bbox:
                tr = bbox.Transform
                mn, mx = bbox.Min, bbox.Max
                corners = [
                    tr.OfPoint(DB.XYZ(mn.X, mn.Y, mn.Z)),
                    tr.OfPoint(DB.XYZ(mx.X, mn.Y, mn.Z)),
                    tr.OfPoint(DB.XYZ(mx.X, mx.Y, mn.Z)),
                    tr.OfPoint(DB.XYZ(mn.X, mx.Y, mn.Z)),
                    tr.OfPoint(DB.XYZ(mn.X, mn.Y, mx.Z)),
                    tr.OfPoint(DB.XYZ(mx.X, mn.Y, mx.Z)),
                    tr.OfPoint(DB.XYZ(mx.X, mx.Y, mx.Z)),
                    tr.OfPoint(DB.XYZ(mn.X, mx.Y, mx.Z)),
                ]
                pairs = [
                    (0, 1), (1, 2), (2, 3), (3, 0),
                    (4, 5), (5, 6), (6, 7), (7, 4),
                    (0, 4), (1, 5), (2, 6), (3, 7)
                ]
                for i, j in pairs:
                    add_edge(corners[i], corners[j])
        except Exception:
            pass

    vertices = list(vertices_map.values())
    if not vertices:
        return {
            "edges": [],
            "center": [0.0, 0.0, 0.0],
            "z_min": 0.0,
            "z_max": 0.0,
            "width": 0.0,
            "depth": 0.0,
            "height": 0.0,
            "angle_deg": 0.0,
            "bbox_min": [0.0, 0.0, 0.0],
            "bbox_max": [0.0, 0.0, 0.0],
        }

    xs = [v[0] for v in vertices]
    ys = [v[1] for v in vertices]
    zs = [v[2] for v in vertices]
    z_min = round(min(zs), 2)
    z_max = round(max(zs), 2)
    center = [
        round((min(xs) + max(xs)) / 2.0, 3),
        round((min(ys) + max(ys)) / 2.0, 3),
        round((z_min + z_max) / 2.0, 3),
    ]

    # Calcular ancho, profundidad, altura y angulo real desde las aristas conectadas a un vertice inferior
    height = round(z_max - z_min, 2)
    width = round(max(xs) - min(xs), 2)
    depth = round(max(ys) - min(ys), 2)
    angle_deg = 0.0

    try:
        # Buscar aristas horizontales en la cara inferior (z cercano a z_min)
        horiz_edges = []
        for e in edges:
            if abs(e[2] - z_min) < 0.05 and abs(e[5] - z_min) < 0.05:
                length = _dist_3d(e[:3], e[3:])
                if length > 1e-3:
                    dx = e[3] - e[0]
                    dy = e[4] - e[1]
                    ang = math.degrees(math.atan2(dy, dx))
                    horiz_edges.append((length, ang))
        if horiz_edges:
            # Agrupar direcciones ortogonales
            horiz_edges.sort(key=lambda item: item[0], reverse=True)
            width = round(horiz_edges[0][0], 2)
            ang0 = horiz_edges[0][1]
            # Normalizar angulo entre -90 y 90
            while ang0 > 90.0:
                ang0 -= 180.0
            while ang0 <= -90.0:
                ang0 += 180.0
            angle_deg = round(ang0, 1)
            # Buscar una arista perpendicular para la profundidad
            for length, ang in horiz_edges[1:]:
                diff = abs((ang - horiz_edges[0][1]) % 180.0)
                if 60.0 < diff < 120.0:
                    depth = round(length, 2)
                    break
    except Exception:
        pass

    return {
        "edges": edges,
        "center": center,
        "z_min": z_min,
        "z_max": z_max,
        "width": width,
        "depth": depth,
        "height": height,
        "angle_deg": angle_deg,
        "bbox_min": [round(min(xs), 3), round(min(ys), 3), round(min(zs), 3)],
        "bbox_max": [round(max(xs), 3), round(max(ys), 3), round(max(zs), 3)],
    }


def get_user_worksets(doc):
    """Devuelve lista ordenada de UserWorksets [{'id': int, 'name': str}]."""
    if not doc or not DB or not doc.IsWorkshared:
        return []
    result = []
    try:
        collector = DB.FilteredWorksetCollector(doc).OfKind(DB.WorksetKind.UserWorkset)
        for ws in collector.ToWorksets():
            result.append({
                "id": get_id_val(ws.Id),
                "name": ws.Name
            })
        result.sort(key=lambda w: w["name"].lower())
    except Exception as ex:
        if logger:
            logger.error("Error leyendo Worksets: {}".format(ex))
    return result


def get_scope_boxes_dashboard_data(doc):
    """Recopila toda la información del modelo para inicializar el Scope Box Manager."""
    if not doc or not DB:
        return {
            "doc_title": "",
            "is_workshared": False,
            "worksets": [],
            "scope_boxes": [],
            "levels": [],
            "grids": [],
            "assignable_views": [],
        }

    is_workshared = bool(doc.IsWorkshared)
    worksets = get_user_worksets(doc)
    ws_table = doc.GetWorksetTable() if is_workshared else None

    # 1. Recolectar Scope Boxes
    sb_elements = (
        DB.FilteredElementCollector(doc)
        .OfCategory(DB.BuiltInCategory.OST_VolumeOfInterest)
        .WhereElementIsNotElementType()
        .ToElements()
    )

    usage_map = {}
    sb_ids_set = set()
    for sb in sb_elements:
        sid = get_id_val(sb.Id)
        sb_ids_set.add(sid)
        usage_map[sid] = {"views": [], "grids": [], "levels": []}

    # 2. Recolectar Vistas y su Scope Box asignada
    assignable_views = []
    view_elements = (
        DB.FilteredElementCollector(doc)
        .OfClass(DB.View)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    for v in view_elements:
        try:
            if v.IsTemplate:
                continue
            v_type = str(v.ViewType)
            if v_type in ("Internal", "ProjectBrowser", "SystemBrowser", "DrawingSheet", "Schedule", "Legend"):
                continue

            p_crop = v.get_Parameter(DB.BuiltInParameter.VIEWER_VOLUME_OF_INTEREST_CROP)
            assigned_sb_id = -1
            can_assign = False
            if p_crop:
                can_assign = not p_crop.IsReadOnly
                if p_crop.HasValue:
                    assigned_sb_id = get_id_val(p_crop.AsElementId())

            vid = get_id_val(v.Id)
            v_info = {
                "id": vid,
                "name": v.Name,
                "view_type": v_type,
                "scope_box_id": assigned_sb_id,
                "can_assign": can_assign,
            }
            if p_crop is not None:
                assignable_views.append(v_info)

            if assigned_sb_id in usage_map:
                usage_map[assigned_sb_id]["views"].append({
                    "id": vid,
                    "name": v.Name,
                    "view_type": v_type,
                })
        except Exception:
            continue

    assignable_views.sort(key=lambda x: (x["view_type"], x["name"].lower()))

    # 3. Recolectar Niveles (usando ProjectElevation en coordenadas internas para alinear con Scope Boxes)
    levels_data = []
    level_elements = (
        DB.FilteredElementCollector(doc)
        .OfCategory(DB.BuiltInCategory.OST_Levels)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    for lvl in level_elements:
        try:
            lid = get_id_val(lvl.Id)
            raw_proj_elev = getattr(lvl, "ProjectElevation", lvl.Elevation)
            elev_m = round(float(raw_proj_elev) * FEET_TO_METERS, 2)
            disp_elev_m = round(float(lvl.Elevation) * FEET_TO_METERS, 2)
            assigned_sb_id = -1
            p_datum = lvl.get_Parameter(DB.BuiltInParameter.DATUM_VOLUME_OF_INTEREST)
            if p_datum and p_datum.HasValue:
                assigned_sb_id = get_id_val(p_datum.AsElementId())

            if assigned_sb_id in usage_map:
                usage_map[assigned_sb_id]["levels"].append({
                    "id": lid,
                    "name": lvl.Name,
                    "elevation": elev_m,
                    "display_elevation": disp_elev_m,
                })

            levels_data.append({
                "id": lid,
                "name": lvl.Name,
                "elevation": elev_m,
                "display_elevation": disp_elev_m,
                "scope_box_id": assigned_sb_id,
            })
        except Exception:
            continue
    levels_data.sort(key=lambda l: l["elevation"])

    # 4. Recolectar Rejillas (para contexto 3D y dependencias)
    grids_data = []
    grid_elements = (
        DB.FilteredElementCollector(doc)
        .OfCategory(DB.BuiltInCategory.OST_Grids)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    for gr in grid_elements:
        try:
            gid = get_id_val(gr.Id)
            assigned_sb_id = -1
            p_datum = gr.get_Parameter(DB.BuiltInParameter.DATUM_VOLUME_OF_INTEREST)
            if p_datum and p_datum.HasValue:
                assigned_sb_id = get_id_val(p_datum.AsElementId())

            if assigned_sb_id in usage_map:
                usage_map[assigned_sb_id]["grids"].append({
                    "id": gid,
                    "name": gr.Name,
                })

            curve = gr.Curve
            if curve:
                p0 = _pt_to_meters(curve.GetEndPoint(0))
                p1 = _pt_to_meters(curve.GetEndPoint(1))
                grids_data.append({
                    "id": gid,
                    "name": gr.Name,
                    "p0": p0,
                    "p1": p1,
                    "scope_box_id": assigned_sb_id,
                })
        except Exception:
            continue

    # 5. Ensamblar datos finales de cada Scope Box
    scope_boxes_data = []
    for sb in sb_elements:
        sid = get_id_val(sb.Id)
        ws_id = -1
        ws_name = "Local (No compartido)"
        if is_workshared and ws_table:
            try:
                ws_obj = ws_table.GetWorkset(sb.WorksetId)
                if ws_obj:
                    ws_id = get_id_val(ws_obj.Id)
                    ws_name = ws_obj.Name
            except Exception:
                ws_name = "Sin Workset"

        geom = _extract_scope_box_geometry(sb)
        deps = usage_map.get(sid, {"views": [], "grids": [], "levels": []})

        # Niveles que atraviesa espacialmente por cota Z
        intersected_levels = [
            {"id": l["id"], "name": l["name"], "elevation": l["elevation"]}
            for l in levels_data
            if (geom["z_min"] - 0.05) <= l["elevation"] <= (geom["z_max"] + 0.05)
        ]

        total_deps = len(deps["views"]) + len(deps["grids"]) + len(deps["levels"])
        scope_boxes_data.append({
            "id": sid,
            "name": sb.Name,
            "workset_id": ws_id,
            "workset_name": ws_name,
            "pinned": bool(getattr(sb, "Pinned", False)),
            "geometry": geom,
            "views": deps["views"],
            "grids": deps["grids"],
            "levels": deps["levels"],
            "intersected_levels": intersected_levels,
            "usage_count": total_deps,
            "is_orphan": total_deps == 0,
        })

    scope_boxes_data.sort(key=lambda item: item["name"].lower())

    return {
        "doc_title": doc.Title or "Modelo Revit",
        "is_workshared": is_workshared,
        "worksets": worksets,
        "scope_boxes": scope_boxes_data,
        "levels": levels_data,
        "grids": grids_data,
        "assignable_views": assignable_views,
    }


def apply_scope_box_changes(doc, payload):
    """Aplica cambios confirmados en Staging (renombrado, worksets, borrado y asignación a vistas)."""
    if not doc or not DB or not revit:
        raise RuntimeError("Contexto de Revit no disponible.")

    renames = payload.get("renames", [])            # [{"id": int, "name": str}]
    workset_changes = payload.get("worksets", [])   # [{"id": int, "workset_id": int}]
    deletes = payload.get("deletes", [])            # [int]
    view_assignments = payload.get("view_assignments", [])  # [{"scope_box_id": int, "view_ids": [int]}]

    stats = {"renamed": 0, "worksets_updated": 0, "deleted": 0, "views_assigned": 0, "errors": []}
    delete_set = set(int(x) for x in deletes)

    with revit.TransactionGroup("Scope Box Manager - Aplicar cambios"):
        # 1. Renombrar y cambiar Worksets primero (para elementos no eliminados)
        if renames or workset_changes:
            with revit.Transaction("Actualizar nombre y workset de Scope Boxes"):
                for item in renames:
                    sid = int(item["id"])
                    if sid in delete_set:
                        continue
                    new_name = (item.get("name") or "").strip()
                    if not new_name:
                        continue
                    el = doc.GetElement(make_element_id(sid))
                    if el and el.Name != new_name:
                        try:
                            el.Name = new_name
                            stats["renamed"] += 1
                        except Exception as ex:
                            stats["errors"].append("No se pudo renombrar ID {} a '{}': {}".format(sid, new_name, ex))

                for item in workset_changes:
                    sid = int(item["id"])
                    if sid in delete_set:
                        continue
                    ws_id = int(item["workset_id"])
                    el = doc.GetElement(make_element_id(sid))
                    if el and doc.IsWorkshared:
                        p = el.get_Parameter(DB.BuiltInParameter.ELEM_PARTITION_PARAM)
                        if p and not p.IsReadOnly:
                            try:
                                p.Set(ws_id)
                                stats["worksets_updated"] += 1
                            except Exception as ex:
                                stats["errors"].append("Error cambiando Workset en ID {}: {}".format(sid, ex))

        # 2. Asignación a Vistas
        if view_assignments:
            with revit.Transaction("Asignar Scope Box a vistas"):
                for item in view_assignments:
                    sb_id_int = int(item.get("scope_box_id", -1))
                    if sb_id_int in delete_set:
                        continue
                    target_eid = (
                        make_element_id(sb_id_int)
                        if sb_id_int > 0
                        else DB.ElementId.InvalidElementId
                    )
                    for vid in item.get("view_ids", []):
                        v = doc.GetElement(make_element_id(int(vid)))
                        if v:
                            p = v.get_Parameter(DB.BuiltInParameter.VIEWER_VOLUME_OF_INTEREST_CROP)
                            if p and not p.IsReadOnly:
                                try:
                                    p.Set(target_eid)
                                    stats["views_assigned"] += 1
                                except Exception as ex:
                                    stats["errors"].append("Error asignando vista ID {}: {}".format(vid, ex))

        # 3. Eliminaciones
        if deletes:
            from System.Collections.Generic import List
            ids_to_del = List[DB.ElementId]()
            for sid in delete_set:
                eid = make_element_id(sid)
                el = doc.GetElement(eid)
                if el:
                    if getattr(el, "Pinned", False):
                        with revit.Transaction("Desbloquear Scope Box antes de eliminar"):
                            el.Pinned = False
                    ids_to_del.Add(eid)
            if ids_to_del.Count > 0:
                with revit.Transaction("Eliminar Scope Boxes"):
                    deleted_ids = doc.Delete(ids_to_del)
                    stats["deleted"] = len(deleted_ids) if deleted_ids else ids_to_del.Count

    return stats


def _get_unique_view_name(doc, base_name):
    existing = set()
    for v in DB.FilteredElementCollector(doc).OfClass(DB.View).ToElements():
        try:
            existing.add(v.Name)
        except Exception:
            pass

    clean_base = (base_name or "3D_ScopeBoxes").strip()
    if clean_base not in existing:
        return clean_base
    idx = 2
    while "{} ({})".format(clean_base, idx) in existing:
        idx += 1
    return "{} ({})".format(clean_base, idx)


def create_isolated_3d_view(doc, uidoc, scope_box_ids, base_name="3D_ScopeBoxes_Isolated"):
    """Crea una vista 3D isométrica limpia mostrando exclusivamente las Scope Boxes seleccionadas."""
    if not doc or not uidoc or not DB or not revit:
        raise RuntimeError("Contexto de Revit no disponible.")
    if not scope_box_ids:
        raise ValueError("Debes seleccionar al menos una Scope Box.")

    from System.Collections.Generic import List

    vft = None
    for item in DB.FilteredElementCollector(doc).OfClass(DB.ViewFamilyType).ToElements():
        if item.ViewFamily == DB.ViewFamily.ThreeDimensional:
            vft = item
            break
    if not vft:
        raise RuntimeError("No se encontró ningún ViewFamilyType 3D en el modelo.")

    elem_ids = List[DB.ElementId]()
    for sid in scope_box_ids:
        eid = make_element_id(int(sid))
        if doc.GetElement(eid):
            elem_ids.Add(eid)

    if elem_ids.Count == 0:
        raise ValueError("Ninguna de las Scope Boxes seleccionadas existe ya en el modelo.")

    view_name = _get_unique_view_name(doc, base_name)
    view_3d = None

    with revit.Transaction("Generar Vista 3D Aislada de Scope Boxes"):
        view_3d = DB.View3D.CreateIsometric(doc, vft.Id)
        view_3d.Name = view_name

        # Ocultar todas las categorías de modelo, importaciones y nubes de puntos
        view_3d.AreModelCategoriesHidden = True
        view_3d.AreImportCategoriesHidden = True
        try:
            view_3d.ArePointCloudsHidden = True
        except Exception:
            pass
        try:
            view_3d.AreAnalyticalModelCategoriesHidden = True
        except Exception:
            pass

        # Asegurar visibilidad de categoría Scope Boxes (OST_VolumeOfInterest)
        try:
            sb_cat = doc.Settings.Categories.get_Item(DB.BuiltInCategory.OST_VolumeOfInterest)
            if sb_cat:
                view_3d.SetCategoryHidden(sb_cat.Id, False)
        except Exception:
            pass

        # Aislar permanentemente solo las Scope Boxes seleccionadas (oculta anotaciones y resto de Scope Boxes)
        view_3d.IsolateElementsTemporary(elem_ids)
        view_3d.ConvertTemporaryHideIsolateToPermanent()

    if view_3d:
        try:
            uidoc.ActiveView = view_3d
            uidoc.ShowElements(elem_ids)
        except Exception:
            pass

    return {
        "view_id": get_id_val(view_3d.Id),
        "view_name": view_3d.Name,
        "count": elem_ids.Count,
    }


def align_active_3d_section_box(doc, uidoc, scope_box_id):
    """Ajusta la Section Box de la vista 3D activa al volumen de la Scope Box seleccionada."""
    if not doc or not uidoc or not DB or not revit:
        raise RuntimeError("Contexto de Revit no disponible.")

    active_view = doc.ActiveView
    if not isinstance(active_view, DB.View3D) or active_view.IsTemplate:
        raise ValueError("La vista activa en Revit debe ser una Vista 3D (no plantilla) para alinear su Section Box.")

    sb = doc.GetElement(make_element_id(int(scope_box_id)))
    if not sb:
        raise ValueError("No se encontró la Scope Box seleccionada.")

    # Construir BoundingBoxXYZ respetando rotación si está disponible en la geometría
    bbox_target = None
    geom_data = _extract_scope_box_geometry(sb)
    edges = geom_data.get("edges", [])

    if edges:
        try:
            # Convertir centro y ejes desde metros a pies
            ang_rad = math.radians(geom_data.get("angle_deg", 0.0))
            cos_a = math.cos(ang_rad)
            sin_a = math.sin(ang_rad)
            axis_x = DB.XYZ(cos_a, sin_a, 0.0)
            axis_y = DB.XYZ(-sin_a, cos_a, 0.0)
            axis_z = DB.XYZ.BasisZ

            c_m = geom_data["center"]
            origin = DB.XYZ(c_m[0] / FEET_TO_METERS, c_m[1] / FEET_TO_METERS, c_m[2] / FEET_TO_METERS)
            tr = DB.Transform.Identity
            tr.Origin = origin
            tr.BasisX = axis_x
            tr.BasisY = axis_y
            tr.BasisZ = axis_z
            inv_tr = tr.Inverse

            # Proyectar todos los vértices al sistema local de la Scope Box
            local_xs, local_ys, local_zs = [], [], []
            for e in edges:
                for p_m in (e[:3], e[3:]):
                    pt_ft = DB.XYZ(p_m[0] / FEET_TO_METERS, p_m[1] / FEET_TO_METERS, p_m[2] / FEET_TO_METERS)
                    lp = inv_tr.OfPoint(pt_ft)
                    local_xs.append(lp.X)
                    local_ys.append(lp.Y)
                    local_zs.append(lp.Z)

            bbox_target = DB.BoundingBoxXYZ()
            bbox_target.Transform = tr
            bbox_target.Min = DB.XYZ(min(local_xs), min(local_ys), min(local_zs))
            bbox_target.Max = DB.XYZ(max(local_xs), max(local_ys), max(local_zs))
        except Exception:
            bbox_target = None

    if bbox_target is None:
        bbox_target = sb.get_BoundingBox(None)

    if not bbox_target:
        raise RuntimeError("No se pudo obtener el volumen límite de la Scope Box.")

    with revit.Transaction("Alinear Section Box a Scope Box"):
        active_view.IsSectionBoxActive = True
        active_view.SetSectionBox(bbox_target)

    try:
        uidoc.RefreshActiveView()
    except Exception:
        pass

    return {"view_name": active_view.Name, "scope_box_name": sb.Name}
