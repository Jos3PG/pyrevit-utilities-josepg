# -*- coding: utf-8 -*-
"""Detector automático de tamaño de papel, orientación y viewports desde TitleBlocks.

Convierte las dimensiones internas de Revit (pies) a milímetros (1 ft = 304.8 mm),
clasifica formatos estándar ISO (A0-A4), ANSI (A-E) y ARCH (A-E) o Custom,
y extrae las cajas normalizadas de Viewports colocados para el previsualizador 2D.
"""

FEET_TO_MM = 304.8
PAPER_TOLERANCE_MM = 6.0

# Formatos estándar definidos como (nombre_formato, lado_largo_mm, lado_corto_mm, enum_revit_pdf)
STANDARD_PAPER_SIZES = [
    ("A0", 1189.0, 841.0, "ISO_A0"),
    ("A1", 841.0, 594.0, "ISO_A1"),
    ("A2", 594.0, 420.0, "ISO_A2"),
    ("A3", 420.0, 297.0, "ISO_A3"),
    ("A4", 297.0, 210.0, "ISO_A4"),
    ("ANSI E", 1117.6, 863.6, "ANSI_E"),
    ("ANSI D", 863.6, 558.8, "ANSI_D"),
    ("ANSI C", 558.8, 431.8, "ANSI_C"),
    ("ANSI B", 431.8, 279.4, "ANSI_B"),
    ("ANSI A", 279.4, 215.9, "ANSI_A"),
    ("ARCH E", 1219.2, 914.4, "ARCH_E"),
    ("ARCH E1", 1066.8, 762.0, "ARCH_E1"),
    ("ARCH D", 914.4, 609.6, "ARCH_D"),
    ("ARCH C", 609.6, 457.2, "ARCH_C"),
    ("ARCH B", 457.2, 304.8, "ARCH_B"),
    ("ARCH A", 304.8, 228.6, "ARCH_A"),
]


def feet_to_mm(feet_val):
    """Convierte pies internos de Revit a milímetros redondeados a 1 decimal."""
    try:
        return round(float(feet_val) * FEET_TO_MM, 1)
    except Exception:
        return 0.0


def classify_paper_dimensions(width_mm, height_mm, tolerance_mm=PAPER_TOLERANCE_MM):
    """Clasifica un par (ancho_mm, alto_mm) en formato estándar y orientación.

    Args:
        width_mm (float): Ancho horizontal del plano/carátula en milímetros.
        height_mm (float): Alto vertical del plano/carátula en milímetros.
        tolerance_mm (float): Tolerancia en milímetros para coincidencia de formato.

    Returns:
        dict: {
            "paper_size": str ("A1", "Custom", etc.),
            "paper_label": str ("A1 (841 x 594 mm)" o "Custom (900 x 600 mm)"),
            "revit_paper_format": str (nombre de DB.ExportPaperFormat),
            "orientation": str ("Landscape" | "Portrait"),
            "width_mm": float,
            "height_mm": float,
        }
    """
    w = round(float(width_mm or 0.0), 1)
    h = round(float(height_mm or 0.0), 1)

    if w <= 0.0 or h <= 0.0:
        return {
            "paper_size": "Sin Carátula",
            "paper_label": "Sin Carátula",
            "revit_paper_format": "Default",
            "orientation": "Landscape",
            "width_mm": 0.0,
            "height_mm": 0.0,
        }

    orientation = "Landscape" if w >= h else "Portrait"
    long_side = max(w, h)
    short_side = min(w, h)

    best_match = None
    best_diff = None

    for fmt_name, std_long, std_short, revit_enum in STANDARD_PAPER_SIZES:
        diff_long = abs(long_side - std_long)
        diff_short = abs(short_side - std_short)
        if diff_long <= tolerance_mm and diff_short <= tolerance_mm:
            total_diff = diff_long + diff_short
            if best_diff is None or total_diff < best_diff:
                best_diff = total_diff
                best_match = (fmt_name, revit_enum)

    if best_match is not None:
        fmt_name, revit_enum = best_match
        label = "{} ({} x {} mm)".format(fmt_name, int(round(w)), int(round(h)))
    else:
        fmt_name = "Custom"
        revit_enum = "Default"
        label = "Custom ({} x {} mm)".format(int(round(w)), int(round(h)))

    return {
        "paper_size": fmt_name,
        "paper_label": label,
        "revit_paper_format": revit_enum,
        "orientation": orientation,
        "width_mm": w,
        "height_mm": h,
    }


def extract_titleblock_info(sheet, titleblock_elements, db_module=None):
    """Extrae dimensiones y origen del cajetín principal de un ViewSheet.

    Args:
        sheet: Instancia de DB.ViewSheet.
        titleblock_elements (list): Lista de FamilyInstance (OST_TitleBlocks) en el plano.
        db_module: Módulo pyrevit.DB (opcional, para lectura de BuiltInParameter).

    Returns:
        dict: Información de formato clasificada + origen bbox en pies (min_x, min_y, max_x, max_y).
    """
    if not titleblock_elements:
        result = classify_paper_dimensions(0.0, 0.0)
        result["titleblock_name"] = ""
        result["bbox_ft"] = None
        return result

    # Usar el primer cajetín (o el de mayor área si hay varios)
    best_tb = None
    best_area = -1.0
    best_bbox = None
    best_w_ft = 0.0
    best_h_ft = 0.0

    for tb in titleblock_elements:
        w_ft = 0.0
        h_ft = 0.0
        bbox_tuple = None

        if db_module is not None:
            try:
                pw = tb.get_Parameter(db_module.BuiltInParameter.SHEET_WIDTH)
                ph = tb.get_Parameter(db_module.BuiltInParameter.SHEET_HEIGHT)
                if pw and ph:
                    w_ft = float(pw.AsDouble())
                    h_ft = float(ph.AsDouble())
            except Exception:
                pass

            if w_ft <= 0.0 or h_ft <= 0.0:
                try:
                    sym = getattr(tb, "Symbol", None)
                    if sym is not None:
                        pw = sym.get_Parameter(db_module.BuiltInParameter.SHEET_WIDTH)
                        ph = sym.get_Parameter(db_module.BuiltInParameter.SHEET_HEIGHT)
                        if pw and ph:
                            w_ft = float(pw.AsDouble())
                            h_ft = float(ph.AsDouble())
                except Exception:
                    pass

        area = w_ft * h_ft
        if area > best_area:
            best_area = area
            best_tb = tb
            best_bbox = bbox_tuple
            best_w_ft = w_ft
            best_h_ft = h_ft

    if best_bbox is None and best_w_ft > 0.0 and best_h_ft > 0.0:
        best_bbox = (0.0, 0.0, best_w_ft, best_h_ft)

    tb_name = ""
    if best_tb is not None:
        try:
            sym = getattr(best_tb, "Symbol", None)
            if sym is not None:
                fam_name = getattr(getattr(sym, "FamilyName", None), "__str__", lambda: "")()
                type_name = getattr(sym, "Name", "")
                if fam_name and type_name:
                    tb_name = "{} : {}".format(fam_name, type_name)
                else:
                    tb_name = type_name or fam_name
            if not tb_name:
                tb_name = getattr(best_tb, "Name", "") or ""
        except Exception:
            tb_name = getattr(best_tb, "Name", "") or ""

    info = classify_paper_dimensions(feet_to_mm(best_w_ft), feet_to_mm(best_h_ft))
    info["titleblock_name"] = tb_name
    info["bbox_ft"] = best_bbox
    return info


def compute_normalized_viewports(viewport_rects_ft, sheet_bbox_ft):
    """Calcula rectángulos normalizados (0..1, origen arriba-izquierda) para el previsualizador 2D.

    Args:
        viewport_rects_ft (list of dict): Cada elemento con
            {"id", "name", "view_type", "min_x", "min_y", "max_x", "max_y"}.
        sheet_bbox_ft (tuple|None): (s_min_x, s_min_y, s_max_x, s_max_y) en pies.

    Returns:
        list of dict: [{"id", "name", "view_type", "x_pct", "y_pct", "w_pct", "h_pct"}]
    """
    if not viewport_rects_ft or not sheet_bbox_ft:
        return []

    s_min_x, s_min_y, s_max_x, s_max_y = sheet_bbox_ft
    sheet_w = float(s_max_x - s_min_x)
    sheet_h = float(s_max_y - s_min_y)
    if sheet_w <= 1e-6 or sheet_h <= 1e-6:
        return []

    normalized = []
    for vp in viewport_rects_ft:
        vx0 = float(vp.get("min_x", 0.0))
        vy0 = float(vp.get("min_y", 0.0))
        vx1 = float(vp.get("max_x", 0.0))
        vy1 = float(vp.get("max_y", 0.0))

        w_pct = max(0.01, min(1.0, abs(vx1 - vx0) / sheet_w))
        h_pct = max(0.01, min(1.0, abs(vy1 - vy0) / sheet_h))
        x_pct = (min(vx0, vx1) - s_min_x) / sheet_w
        # En Canvas HTML el origen Y está arriba, mientras en Revit Y crece hacia arriba
        y_pct = (s_max_y - max(vy0, vy1)) / sheet_h

        normalized.append({
            "id": vp.get("id", -1),
            "name": vp.get("name", "Vista"),
            "view_type": vp.get("view_type", ""),
            "x_pct": round(x_pct, 4),
            "y_pct": round(y_pct, 4),
            "w_pct": round(w_pct, 4),
            "h_pct": round(h_pct, 4),
        })

    return normalized


def is_box_outside_titleblock(el_bbox_tuple, tb_bbox_tuple, tolerance_ft=0.005):
    """Determina si la caja 2D de un elemento queda completamente fuera de la carátula.

    Args:
        el_bbox_tuple (tuple): (min_x, min_y, max_x, max_y) del elemento en pies.
        tb_bbox_tuple (tuple): (min_x, min_y, max_x, max_y) de la carátula en pies.
        tolerance_ft (float): Tolerancia en pies (~1.5 mm por defecto).

    Returns:
        bool: True si el elemento está íntegramente fuera del rectángulo del cajetín.
    """
    if not el_bbox_tuple or not tb_bbox_tuple:
        return False

    ex0, ey0, ex1, ey1 = el_bbox_tuple
    tx0, ty0, tx1, ty1 = tb_bbox_tuple

    el_min_x, el_max_x = min(float(ex0), float(ex1)), max(float(ex0), float(ex1))
    el_min_y, el_max_y = min(float(ey0), float(ey1)), max(float(ey0), float(ey1))
    tb_min_x, tb_max_x = min(float(tx0), float(tx1)), max(float(tx0), float(tx1))
    tb_min_y, tb_max_y = min(float(ty0), float(ty1)), max(float(ty0), float(ty1))
    tol = float(tolerance_ft or 0.0)

    return (
        el_max_x < (tb_min_x - tol)
        or el_min_x > (tb_max_x + tol)
        or el_max_y < (tb_min_y - tol)
        or el_min_y > (tb_max_y + tol)
    )


def _bbox_to_tuple(bbox):
    if bbox is None:
        return None
    return (
        float(bbox.Min.X),
        float(bbox.Min.Y),
        float(bbox.Max.X),
        float(bbox.Max.Y),
    )


def collect_element_ids_outside_titleblock(doc, sheet, db_module=None, tolerance_ft=0.005):
    """Recolecta los ElementId de elementos en un ViewSheet situados fuera de su carátula.

    Se invoca únicamente bajo demanda durante la exportación (nunca en la carga inicial).
    """
    if doc is None or sheet is None or db_module is None:
        return []

    tb_elems = (
        db_module.FilteredElementCollector(doc, sheet.Id)
        .OfCategory(db_module.BuiltInCategory.OST_TitleBlocks)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    if not tb_elems:
        return []

    tb_bbox_tuple = None
    best_area = -1.0
    tb_ids = set()
    for tb in tb_elems:
        try:
            tb_id_val = int(getattr(tb.Id, "Value", getattr(tb.Id, "IntegerValue", -1)))
            tb_ids.add(tb_id_val)
            b_tuple = _bbox_to_tuple(tb.get_BoundingBox(sheet))
            if b_tuple is None:
                continue
            area = abs(b_tuple[2] - b_tuple[0]) * abs(b_tuple[3] - b_tuple[1])
            if area > best_area:
                best_area = area
                tb_bbox_tuple = b_tuple
        except Exception:
            continue

    if tb_bbox_tuple is None:
        return []

    sheet_id_val = int(getattr(sheet.Id, "Value", getattr(sheet.Id, "IntegerValue", -1)))
    outside_ids = []

    sheet_elems = (
        db_module.FilteredElementCollector(doc, sheet.Id)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    for el in sheet_elems:
        try:
            el_id_val = int(getattr(el.Id, "Value", getattr(el.Id, "IntegerValue", -1)))
            if el_id_val == sheet_id_val or el_id_val in tb_ids:
                continue
            if hasattr(el, "IsHidden") and el.IsHidden(sheet):
                continue
            if hasattr(el, "CanBeHidden") and not el.CanBeHidden(sheet):
                continue
            el_bbox = _bbox_to_tuple(el.get_BoundingBox(sheet))
            if el_bbox is None:
                continue
            if is_box_outside_titleblock(el_bbox, tb_bbox_tuple, tolerance_ft=tolerance_ft):
                outside_ids.append(el.Id)
        except Exception:
            continue

    return outside_ids
