# -*- coding: utf-8 -*-
"""Consultas rápidas de Revit API para Planos, Vistas, Parámetros, ViewSheetSets y Setups CAD.

Cumple las normas de rendimiento de pyRevit:
- Cero transacciones para operaciones de lectura.
- Uso de FilteredElementCollector nativo con filtros rápidos antes de iterar en Python.
- Un único pase de colección para TitleBlocks y Viewports evitando consultas O(N).
"""

import os
from collections import defaultdict

try:
    from pyrevit import DB, revit, coreutils
    logger = coreutils.logger.get_logger(__file__)
except ImportError:
    DB = None
    revit = None
    logger = None

from pyexporter.detectors.titleblock_detector import extract_titleblock_info

# Tipos de vista considerados exportables (se excluyen plantillas, navegadores y tablas)
EXPORTABLE_VIEW_TYPES = set([
    "FloorPlan",
    "CeilingPlan",
    "Elevation",
    "Section",
    "ThreeD",
    "DraftingView",
    "AreaPlan",
    "EngineeringPlan",
    "Legend",
    "Detail",
    "Rendering",
])

# Parámetros clave sugeridos por defecto en el constructor de nombres y tabla
SUGGESTED_SHEET_PARAMS = [
    "Sheet Number",
    "Sheet Name",
    "Current Revision",
    "Current Revision Date",
    "Discipline",
    "Sub-Discipline",
    "Drawn By",
    "Checked By",
    "Approved By",
    "Designed By",
    "Sheet Issue Date",
]

SUGGESTED_VIEW_PARAMS = [
    "View Name",
    "Title on Sheet",
    "Discipline",
    "Sub-Discipline",
    "View Scale",
    "Detail Level",
    "Associated Level",
    "Phase",
]

SUGGESTED_PROJECT_PARAMS = [
    "Project Number",
    "Project Name",
    "Client Name",
    "Project Status",
    "Project Issue Date",
    "Building Name",
    "Organization Name",
    "Author",
]


def get_id_val(element_id):
    """Obtiene el entero de un ElementId compatible con Revit 2022-2023 y 2024+."""
    if element_id is None:
        return -1
    if isinstance(element_id, int):
        return element_id
    try:
        return int(getattr(element_id, "Value", getattr(element_id, "IntegerValue", -1)))
    except Exception:
        return -1


def make_element_id(int_val):
    """Construye un DB.ElementId compatible con Revit 2022-2023 (int) y 2024+ (Int64)."""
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


def _safe_param_value(param):
    """Extrae el valor legible de un parámetro de Revit como texto limpio."""
    if param is None or not param.HasValue:
        return ""
    try:
        st = param.StorageType
        if st == DB.StorageType.String:
            return (param.AsString() or "").strip()
        val_str = param.AsValueString()
        if val_str is not None:
            return str(val_str).strip()
        if st == DB.StorageType.Integer:
            return str(param.AsInteger())
        if st == DB.StorageType.Double:
            return str(round(param.AsDouble(), 4))
        if st == DB.StorageType.ElementId:
            return str(get_id_val(param.AsElementId()))
    except Exception:
        pass
    return ""


def _extract_element_params(element):
    """Extrae un diccionario {nombre_parametro: valor_str} de todos los parámetros legibles."""
    params_dict = {}
    if element is None:
        return params_dict
    try:
        for param in element.Parameters:
            try:
                defn = param.Definition
                if defn is None:
                    continue
                p_name = defn.Name
                if not p_name:
                    continue
                val = _safe_param_value(param)
                # Conservar el primer valor no vacío si hay duplicados de definición
                if p_name not in params_dict or (not params_dict[p_name] and val):
                    params_dict[p_name] = val
            except Exception:
                continue
    except Exception:
        pass
    return params_dict


def _find_param_ci(params_dict, candidates):
    """Busca insensible a mayúsculas el primer valor no vacío entre nombres candidatos."""
    if not params_dict:
        return ""
    lower_map = {}
    for k, v in params_dict.items():
        lk = k.lower()
        if lk not in lower_map or (not lower_map[lk] and v):
            lower_map[lk] = v
    for cand in candidates:
        val = lower_map.get(cand.lower(), "")
        if val:
            return val
    return ""


def get_project_info_params(doc):
    """Lee todos los parámetros de ProjectInformation del modelo."""
    if doc is None or DB is None:
        return {}
    try:
        proj_info = doc.ProjectInformation
        params = _extract_element_params(proj_info)
        # Normalizar algunos alias comunes
        if "Project Number" not in params:
            p_num = _safe_param_value(proj_info.get_Parameter(DB.BuiltInParameter.PROJECT_NUMBER))
            if p_num:
                params["Project Number"] = p_num
        if "Project Name" not in params:
            p_name = _safe_param_value(proj_info.get_Parameter(DB.BuiltInParameter.PROJECT_NAME))
            if p_name:
                params["Project Name"] = p_name
        return params
    except Exception as ex:
        if logger:
            logger.debug("No se pudo leer ProjectInformation: {}".format(ex))
        return {}


def get_revit_sheet_sets(doc):
    """Obtiene todos los conjuntos nativos DB.ViewSheetSet guardados en el documento."""
    if doc is None or DB is None:
        return []
    sets_list = []
    try:
        collector = DB.FilteredElementCollector(doc).OfClass(DB.ViewSheetSet)
        for vss in collector:
            try:
                view_ids = [get_id_val(v.Id) for v in vss.Views]
                sets_list.append({
                    "id": get_id_val(vss.Id),
                    "name": vss.Name,
                    "source": "revit",
                    "element_ids": view_ids,
                    "count": len(view_ids),
                })
            except Exception:
                continue
        sets_list.sort(key=lambda x: x["name"].lower())
    except Exception as ex:
        if logger:
            logger.error("Error leyendo ViewSheetSet: {}".format(ex))
    return sets_list


def save_revit_sheet_set(doc, set_name, element_ids):
    """Crea o actualiza un DB.ViewSheetSet nativo en el documento de Revit."""
    if doc is None or DB is None or revit is None:
        raise RuntimeError("API de Revit no disponible.")
    clean_name = (set_name or "").strip()
    if not clean_name:
        raise ValueError("El nombre del Set no puede estar vacío.")

    view_set = DB.ViewSet()
    valid_count = 0
    for eid in element_ids or []:
        el = doc.GetElement(make_element_id(eid))
        if el is not None and isinstance(el, DB.View):
            view_set.Insert(el)
            valid_count += 1

    if valid_count == 0:
        raise ValueError("No hay planos o vistas válidas seleccionadas para guardar en el Set.")

    # Buscar si ya existe un ViewSheetSet con ese nombre
    existing_set = None
    for vss in DB.FilteredElementCollector(doc).OfClass(DB.ViewSheetSet):
        if vss.Name == clean_name:
            existing_set = vss
            break

    with revit.Transaction("PyExporter: Guardar Set de Planos"):
        print_mgr = doc.PrintManager
        print_mgr.PrintRange = DB.PrintRange.Select
        vss_setting = print_mgr.ViewSheetSetting

        if existing_set is not None:
            vss_setting.CurrentViewSheetSet = existing_set
            vss_setting.CurrentViewSheetSet.Views = view_set
            vss_setting.Save()
        else:
            vss_setting.CurrentViewSheetSet.Views = view_set
            vss_setting.SaveAs(clean_name)

    return {
        "name": clean_name,
        "count": valid_count,
        "updated": existing_set is not None,
    }


def delete_revit_sheet_set(doc, set_name):
    """Elimina un DB.ViewSheetSet nativo por su nombre."""
    if doc is None or DB is None or revit is None:
        raise RuntimeError("API de Revit no disponible.")
    clean_name = (set_name or "").strip()
    existing_set = None
    for vss in DB.FilteredElementCollector(doc).OfClass(DB.ViewSheetSet):
        if vss.Name == clean_name:
            existing_set = vss
            break

    if existing_set is None:
        raise ValueError("No se encontró el Set de Revit '{}'.".format(clean_name))

    with revit.Transaction("PyExporter: Eliminar Set de Planos"):
        print_mgr = doc.PrintManager
        print_mgr.PrintRange = DB.PrintRange.Select
        vss_setting = print_mgr.ViewSheetSetting
        vss_setting.CurrentViewSheetSet = existing_set
        vss_setting.Delete()

    return {"name": clean_name, "deleted": True}


def get_dwg_export_setups(doc):
    """Obtiene los nombres de configuraciones ExportDWGSettings guardadas en el modelo."""
    if doc is None or DB is None:
        return []
    setups = []
    try:
        names = DB.BaseExportOptions.GetPredefinedSetupNames(doc)
        for n in names:
            setups.append(str(n))
    except Exception:
        try:
            for item in DB.FilteredElementCollector(doc).OfClass(DB.ExportDWGSettings):
                setups.append(item.Name)
        except Exception:
            pass
    return sorted(setups, key=lambda x: x.lower())


def get_pyexporter_initial_data(doc):
    """Recolecta en un pase optimizado todos los planos, vistas, parámetros y configuraciones."""
    if doc is None or DB is None:
        return {}

    # 1. Pre-recolectar todos los cajetines (OST_TitleBlocks) agrupados por OwnerViewId
    tb_by_sheet = defaultdict(list)
    try:
        tb_collector = (
            DB.FilteredElementCollector(doc)
            .OfCategory(DB.BuiltInCategory.OST_TitleBlocks)
            .WhereElementIsNotElementType()
            .ToElements()
        )
        for tb in tb_collector:
            owner_id = get_id_val(getattr(tb, "OwnerViewId", None))
            if owner_id > 0:
                tb_by_sheet[owner_id].append(tb)
    except Exception as ex:
        if logger:
            logger.warning("Error recolectando TitleBlocks: {}".format(ex))

    # 2. Pre-recolectar todas las vistas una vez para resolver nombres en viewports rápidamente
    views_cache = {}
    all_views = (
        DB.FilteredElementCollector(doc)
        .OfClass(DB.View)
        .WhereElementIsNotElementType()
        .ToElements()
    )
    for v in all_views:
        views_cache[get_id_val(v.Id)] = v

    items = []
    element_param_names = set()

    # 3. Procesar Planos (ViewSheet) y Vistas (View) desde el caché sin consultas gráficas
    for vid, v in views_cache.items():
        try:
            if isinstance(v, DB.ViewSheet):
                is_ph = bool(getattr(v, "IsPlaceholder", False))
                params = _extract_element_params(v)
                sheet_num = getattr(v, "SheetNumber", "") or params.get("Sheet Number", "")
                sheet_name = getattr(v, "Name", "") or params.get("Sheet Name", "")
                params["Sheet Number"] = sheet_num
                params["Sheet Name"] = sheet_name

                tb_info = extract_titleblock_info(v, tb_by_sheet.get(vid, []), db_module=DB)

                discipline = _find_param_ci(params, ["Discipline", "Disciplina", "Sheet Group", "Category", "Sub-Discipline"])
                revision = _find_param_ci(params, ["Current Revision", "Revisión actual", "Revision"])
                rev_date = _find_param_ci(params, ["Current Revision Date", "Fecha de revisión actual"])

                for pk in params.keys():
                    element_param_names.add(pk)

                items.append({
                    "id": vid,
                    "kind": "sheet",
                    "number": sheet_num,
                    "name": sheet_name,
                    "view_type": "Sheet",
                    "discipline": discipline,
                    "revision": revision,
                    "revision_date": rev_date,
                    "scale": "",
                    "is_placeholder": is_ph,
                    "paper_size": tb_info["paper_size"],
                    "paper_label": tb_info["paper_label"],
                    "revit_paper_format": tb_info["revit_paper_format"],
                    "width_mm": tb_info["width_mm"],
                    "height_mm": tb_info["height_mm"],
                    "orientation": tb_info["orientation"],
                    "titleblock_name": tb_info.get("titleblock_name", ""),
                    "viewports": [],
                    "params": params,
                })
            else:
                if getattr(v, "IsTemplate", False):
                    continue
                vtype_str = str(getattr(v, "ViewType", ""))
                if vtype_str not in EXPORTABLE_VIEW_TYPES:
                    continue
                if not getattr(v, "CanBePrinted", True):
                    continue

                params = _extract_element_params(v)
                v_name = getattr(v, "Name", "") or ""
                params["View Name"] = v_name
                params["View Type"] = vtype_str

                scale_str = ""
                try:
                    sc = int(getattr(v, "Scale", 0))
                    if sc > 0:
                        scale_str = "1:{}".format(sc)
                        params["View Scale"] = scale_str
                except Exception:
                    pass

                discipline = _find_param_ci(params, ["Discipline", "Disciplina", "Sub-Discipline"])
                for pk in params.keys():
                    element_param_names.add(pk)

                items.append({
                    "id": vid,
                    "kind": "view",
                    "number": vtype_str,
                    "name": v_name,
                    "view_type": vtype_str,
                    "discipline": discipline,
                    "revision": "",
                    "revision_date": "",
                    "scale": scale_str,
                    "is_placeholder": False,
                    "paper_size": "Vista",
                    "paper_label": "Vista ({})".format(scale_str or "Sin escala"),
                    "revit_paper_format": "Default",
                    "width_mm": 0.0,
                    "height_mm": 0.0,
                    "orientation": "Landscape",
                    "titleblock_name": "",
                    "viewports": [],
                    "params": params,
                })
        except Exception as ex:
            if logger:
                logger.debug("Error procesando vista/plano {}: {}".format(vid, ex))

    # Ordenar planos por número y luego vistas por tipo/nombre
    items.sort(key=lambda x: (0 if x["kind"] == "sheet" else 1, x["number"].lower(), x["name"].lower()))

    project_info = get_project_info_params(doc)
    project_param_names = sorted(project_info.keys(), key=lambda x: x.lower())
    element_param_list = sorted(element_param_names, key=lambda x: x.lower())

    revit_version = ""
    doc_path = ""
    try:
        revit_version = str(doc.Application.VersionNumber)
        doc_path = doc.PathName or ""
    except Exception:
        pass

    default_export_dir = os.path.dirname(doc_path) if doc_path else os.path.join(os.path.expanduser("~"), "Desktop")

    return {
        "doc_title": doc.Title or "Modelo Revit",
        "doc_path": doc_path,
        "default_export_dir": default_export_dir,
        "revit_version": revit_version,
        "items": items,
        "project_info": project_info,
        "element_params": element_param_list,
        "project_params": project_param_names,
        "suggested_params": {
            "sheet": SUGGESTED_SHEET_PARAMS,
            "view": SUGGESTED_VIEW_PARAMS,
            "project": SUGGESTED_PROJECT_PARAMS,
        },
        "revit_sets": get_revit_sheet_sets(doc),
        "dwg_setups": get_dwg_export_setups(doc),
    }
